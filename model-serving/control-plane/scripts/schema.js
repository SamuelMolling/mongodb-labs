import { tuning } from "../src/config.js";

/**
 * Collection validators and indexes, as data. setup-db.js applies them; the
 * smoke test checks their shape offline; e2e.js proves they hold on a real
 * cluster.
 *
 * The conditional update makes a deployment change atomic; the validators
 * make the resulting STATE valid. A validator holds for every writer,
 * including the script someone runs by hand at 3 a.m. during an incident.
 */

export const versionValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["modelId", "version", "artifact", "inputSchema", "baseline", "registeredAt"],
    properties: {
      modelId: { bsonType: "string" },
      version: { bsonType: ["int", "long"], minimum: 1 },
      artifact: {
        bsonType: "object",
        required: ["uri", "sha256"],
        properties: {
          uri: { bsonType: "string", pattern: "^(gridfs|file|s3|gs|https)://" },
          // A version without a digest cannot be served safely: there is no
          // way to prove the bytes a node loaded are the bytes evaluated.
          sha256: { bsonType: "string", pattern: "^[a-f0-9]{64}$" },
        },
      },
      inputSchema: {
        bsonType: "array",
        minItems: 1,
        items: {
          bsonType: "object",
          required: ["name", "type"],
          properties: { name: { bsonType: "string" }, type: { enum: ["double", "int"] } },
        },
      },
      baseline: { bsonType: "object" },
    },
  },
};

const routesOf = (mode) => ({
  $filter: { input: "$routes", cond: { $eq: ["$$this.mode", mode] } },
});
const sumWeights = (input) => ({
  $reduce: { input, initialValue: 0, in: { $add: ["$$value", "$$this.weight"] } },
});

/**
 * Deployments: the $jsonSchema covers each route; the $expr covers the
 * invariants ACROSS routes that $jsonSchema cannot express:
 *
 *   - at most one primary, one canary, one shadow
 *   - primary + canary weights sum to exactly 10,000 (or there is no primary)
 *
 * "One version in production per model" used to need a partial unique index
 * across version documents. With the routes as the only source of truth it
 * is a property of a single document, checked on every write.
 */
export const deploymentValidator = {
  $and: [
    {
      $jsonSchema: {
        bsonType: "object",
        required: ["modelId", "routes", "revision", "history"],
        properties: {
          revision: { bsonType: ["int", "long"], minimum: 0 },
          routes: {
            bsonType: "array",
            maxItems: 3,
            items: {
              bsonType: "object",
              required: ["versionId", "weight", "mode"],
              properties: {
                versionId: { bsonType: "objectId" },
                weight: { bsonType: ["int", "long"], minimum: 0, maximum: tuning.totalWeight },
                mode: { enum: ["primary", "canary", "shadow"] },
              },
            },
          },
          history: { bsonType: "array", maxItems: tuning.historyKept },
        },
      },
    },
    {
      $expr: {
        $and: [
          { $lte: [{ $size: routesOf("primary") }, 1] },
          { $lte: [{ $size: routesOf("canary") }, 1] },
          { $lte: [{ $size: routesOf("shadow") }, 1] },
          {
            $cond: [
              { $eq: [{ $size: routesOf("primary") }, 0] },
              { $eq: [{ $size: "$routes" }, 0] },
              {
                $eq: [
                  { $add: [sumWeights(routesOf("primary")), sumWeights(routesOf("canary"))] },
                  tuning.totalWeight,
                ],
              },
            ],
          },
        ],
      },
    },
  ],
};

export const regularIndexes = {
  model_versions: [
    { key: { modelId: 1, version: 1 }, options: { unique: true, name: "model_version_unique" } },
  ],
  serving_nodes: [
    { key: { lastSeen: 1 }, options: { expireAfterSeconds: tuning.nodeTtlSec, name: "dead_nodes_ttl" } },
    { key: { "deployments.deploymentId": 1 }, options: { name: "nodes_by_deployment" } },
  ],
  inference_log: [
    // Time series secondary index on metaField subfields + timeField.
    { key: { "meta.deploymentId": 1, "meta.versionId": 1, ts: -1 }, options: { name: "by_version_time" } },
  ],
  alerts: [{ key: { deploymentId: 1, status: 1, lastSeen: -1 }, options: { name: "open_alerts" } }],
};

export const timeSeries = {
  name: "inference_log",
  options: {
    timeseries: { timeField: "ts", metaField: "meta", granularity: "seconds" },
    expireAfterSeconds: tuning.inferenceLogTtlDays * 24 * 3600,
  },
};
