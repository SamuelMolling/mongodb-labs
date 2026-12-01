import { ObjectId } from "mongodb";
import { Collections, getDB } from "./db.js";
import { tuning } from "./config.js";
import { HttpError, badRequest, conflict, notFound } from "./errors.js";
import {
  validateRoutes,
  primaryRoute,
  routesForPromotion,
  routesForCanary,
  routesForShadow,
  roleIn,
} from "./routing.js";

/**
 * The registry: models, versions, deployments, and every operation that
 * changes what a deployment serves.
 *
 * The data model is what makes this simple:
 *
 *   model_versions  IMMUTABLE. Written once at registration, never updated.
 *                   No "stage" field: whether a version is in production is
 *                   not a property of the version, it is a property of a
 *                   deployment.
 *   deployments     ONE document per deployment holds everything that
 *                   changes: the routes, the revision, the version to roll
 *                   back to, and the recent history.
 *
 * So every change -- promote, canary, shadow, rollback -- is ONE
 * findOneAndUpdate on ONE document. MongoDB makes single-document writes
 * atomic, so there is no transaction, no "archive the old one, promote the
 * new one" pair of writes that can half-happen, and no second document whose
 * stage could disagree with the routes.
 *
 * The update is conditional on the revision the caller read (optimistic
 * lock): if someone changed the deployment in between, nothing is written
 * and the caller gets a 409 with the current state.
 *
 * Reading the target version happens OUTSIDE that update, and that is safe
 * precisely because versions are immutable: nothing about version 42 can
 * change between the read and the write.
 */

const col = {
  models: () => getDB().collection(Collections.models),
  versions: () => getDB().collection(Collections.versions),
  deployments: () => getDB().collection(Collections.deployments),
};

export const deploymentIdFor = (modelId, env = "prod") => `${modelId}/${env}`;

const MODEL_ID = /^[a-z0-9][a-z0-9-]{1,62}$/;

export function toObjectId(id, what = "id") {
  if (id instanceof ObjectId) return id;
  if (typeof id === "string" && ObjectId.isValid(id) && id.length === 24) return new ObjectId(id);
  throw badRequest(`${what} is not a valid ObjectId`);
}

/* ========================================================================== */
/* Models                                                                     */
/* ========================================================================== */

/**
 * Creates the model and its (empty) prod deployment. Both writes are
 * idempotent upserts, so a crash between them is fixed by running the same
 * call again -- which is why this needs no transaction either.
 */
export async function createModel({ _id, owner, task, description }, actor = "system") {
  if (!MODEL_ID.test(_id || "")) {
    throw badRequest("model id must be lowercase letters, digits and dashes (2-63 chars)");
  }
  const now = new Date();
  const depId = deploymentIdFor(_id);
  await col.deployments().updateOne(
    { _id: depId },
    {
      $setOnInsert: {
        modelId: _id, env: "prod", routes: [], revision: 0, previous: null, history: [],
        createdAt: now, updatedAt: now, updatedBy: actor,
      },
    },
    { upsert: true },
  );
  const res = await col.models().updateOne(
    { _id },
    {
      $setOnInsert: {
        owner: owner || null, task: task || "binary_classification",
        description: description || "", lastVersion: 0, createdAt: now,
      },
    },
    { upsert: true },
  );
  if (res.upsertedCount === 0) throw conflict(`model "${_id}" already exists`);
  return { model: { _id }, deployment: await getDeployment(depId) };
}

export async function listModels() {
  return col.models().find({}).sort({ _id: 1 }).toArray();
}

export async function getModel(modelId) {
  const m = await col.models().findOne({ _id: modelId });
  if (!m) throw notFound(`model "${modelId}" not found`);
  return m;
}

/* ========================================================================== */
/* Versions                                                                   */
/* ========================================================================== */

const REQUIRED_VERSION_FIELDS = ["artifact", "inputSchema", "baseline"];

/**
 * Registers an immutable version.
 *
 * The version NUMBER comes from a counter on the model document ($inc is
 * atomic), not from "find the max and add one", which two concurrent training
 * jobs would both read as 41 and both turn into 42.
 *
 * The artifact must already be uploaded: the registry points at bytes, it
 * does not hold them. The sha256 is what lets a serving node prove that the
 * bytes it loaded are the bytes these metrics describe.
 */
export async function registerVersion(modelId, body) {
  for (const f of REQUIRED_VERSION_FIELDS) {
    if (body?.[f] == null) throw badRequest(`missing field "${f}"`);
  }
  const a = body.artifact;
  if (!a.uri || !/^[a-f0-9]{64}$/.test(a.sha256 || "")) {
    throw badRequest("artifact needs a uri and a lowercase hex sha256");
  }
  if (!Array.isArray(body.inputSchema) || body.inputSchema.length === 0) {
    throw badRequest("inputSchema must be a non-empty array of { name, type }");
  }

  const counter = await col.models().findOneAndUpdate(
    { _id: modelId },
    { $inc: { lastVersion: 1 } },
    { returnDocument: "after" },
  );
  if (!counter) throw notFound(`model "${modelId}" not found`);

  const doc = {
    modelId,
    version: counter.lastVersion,
    framework: body.framework || null,
    artifact: { uri: a.uri, sha256: a.sha256, bytes: a.bytes ?? null, format: a.format || "onnx" },
    inputSchema: body.inputSchema,
    output: body.output || null,
    metrics: body.metrics || {},
    trainingRef: body.trainingRef || {},
    baseline: body.baseline,
    description: body.description || "",
    registeredAt: new Date(),
  };

  try {
    const { insertedId } = await col.versions().insertOne(doc);
    return { _id: insertedId, ...doc };
  } catch (e) {
    // 121 = DocumentValidationFailure: the $jsonSchema validator said no.
    if (e.code === 121) {
      throw badRequest("version rejected by schema validation", e.errInfo?.details);
    }
    throw e;
  }
}

/** Versions, newest first, each with the role it plays in the prod deployment. */
export async function listVersions(modelId) {
  const [versions, dep] = await Promise.all([
    col.versions().find({ modelId }, { projection: { baseline: 0 } }).sort({ version: -1 }).toArray(),
    col.deployments().findOne({ _id: deploymentIdFor(modelId) }),
  ]);
  return versions.map((v) => ({ ...v, role: roleIn(dep, v._id) }));
}

export async function getVersion(versionId) {
  const v = await col.versions().findOne({ _id: toObjectId(versionId, "versionId") });
  if (!v) throw notFound("version not found");
  return v;
}

async function versionOf(modelId, versionId) {
  const v = await col.versions().findOne(
    { _id: toObjectId(versionId, "versionId"), modelId },
    { projection: { _id: 1, version: 1 } },
  );
  if (!v) throw notFound("version not found for this model");
  return v;
}

/* ========================================================================== */
/* Deployments                                                                */
/* ========================================================================== */

export async function getDeployment(deploymentId) {
  const d = await col.deployments().findOne({ _id: deploymentId });
  if (!d) throw notFound(`deployment "${deploymentId}" not found`);
  return d;
}

/** Newest first. The deployment keeps the last tuning.historyKept entries. */
export async function listHistory(deploymentId, limit = 50) {
  const d = await getDeployment(deploymentId);
  return [...(d.history || [])].reverse().slice(0, Math.min(Number(limit) || 50, tuning.historyKept));
}

/**
 * The shared skeleton of every deployment change.
 *
 * `plan(dep)` decides the new routes from the current ones (and may read
 * immutable versions). This function owns what must never differ between
 * operations: route validation, the revision check, the $inc, and the
 * history entry -- all in ONE conditional update on ONE document.
 */
async function changeDeployment(deploymentId, expectedRevision, actor, plan) {
  if (!Number.isInteger(expectedRevision)) {
    throw badRequest(
      "expectedRevision is required: send the revision you are changing, " +
        "so a concurrent change fails instead of being silently overwritten",
    );
  }

  const dep = await getDeployment(deploymentId);
  if (dep.revision !== expectedRevision) {
    throw conflict(
      `deployment is at revision ${dep.revision}, not ${expectedRevision}: someone changed it since you looked`,
      { current: dep },
    );
  }

  const { routes, action, version, note, previous } = await plan(dep);
  const problems = validateRoutes(routes);
  if (problems.length) throw badRequest("invalid routes", problems);

  const now = new Date();
  const set = { routes, updatedAt: now, updatedBy: actor };
  if (previous !== undefined) set.previous = previous;

  let updated;
  try {
    updated = await col.deployments().findOneAndUpdate(
      { _id: deploymentId, revision: expectedRevision }, // optimistic lock
      {
        $set: set,
        $inc: { revision: 1 },
        // The audit trail lives in the same document, so it is written by
        // the same atomic update: a change without its history entry cannot
        // exist. $slice keeps the array bounded (the 16 MB limit is not a
        // place to discover an unbounded array).
        $push: {
          history: {
            $each: [{
              revision: expectedRevision + 1,
              action,
              versionId: version?._id ?? null,
              version: version?.version ?? null,
              routes,
              actor,
              note: note || "",
              at: now,
            }],
            $slice: -tuning.historyKept,
          },
        },
      },
      { returnDocument: "after" },
    );
  } catch (e) {
    if (e.code === 121) throw badRequest("deployment rejected by schema validation", e.errInfo?.details);
    throw e;
  }

  if (!updated) {
    // Someone else's update matched first. Nothing of ours was written.
    throw conflict("concurrent change to deployment: reload and retry", {
      current: await col.deployments().findOne({ _id: deploymentId }),
    });
  }
  return updated;
}

const asPrevious = (r) => (r ? { versionId: r.versionId, version: r.version } : null);

/**
 * Full rollout of one version: it becomes the primary at 100%; the canary is
 * dropped; the old primary is remembered as `previous`, which is what
 * rollback restores.
 */
export async function promote(deploymentId, { versionId, expectedRevision, actor = "system", note, action = "promote" }) {
  return changeDeployment(deploymentId, expectedRevision, actor, async (dep) => {
    const target = await versionOf(dep.modelId, versionId);
    const current = primaryRoute(dep.routes);
    if (current && String(current.versionId) === String(target._id)) {
      throw conflict(`v${target.version} is already the primary`);
    }
    return {
      routes: routesForPromotion(dep.routes, target),
      previous: asPrevious(current),
      action,
      version: target,
      note: note || `v${target.version} to 100%`,
    };
  });
}

/**
 * Rollback = promote `previous`. Same update, same lock, same history entry:
 * there is no separate rollback path to rot from disuse.
 */
export async function rollback(deploymentId, { expectedRevision, actor = "system", note }) {
  const dep = await getDeployment(deploymentId);
  if (!dep.previous) throw conflict("nothing to roll back to: no previous primary");
  return promote(deploymentId, {
    versionId: String(dep.previous.versionId),
    expectedRevision,
    actor,
    action: "rollback",
    note: note || `rollback to v${dep.previous.version}`,
  });
}

/**
 * Canary: a second live route with a small weight. Finishing the rollout is
 * a promote(); a canary never reaches 100%.
 */
export async function setCanary(deploymentId, { versionId, weight, expectedRevision, actor = "system", note }) {
  return changeDeployment(deploymentId, expectedRevision, actor, async (dep) => {
    const w = Number(weight);
    const target = w === 0 ? null : await versionOf(dep.modelId, versionId);
    let routes;
    try {
      routes = routesForCanary(dep.routes, target, w);
    } catch (e) {
      throw badRequest(e.message);
    }
    return {
      routes,
      action: w === 0 ? "canary_stop" : "canary",
      version: target,
      note: note || (target ? `v${target.version} canary at ${(w / 100).toFixed(2)}%` : "canary removed"),
    };
  });
}

/** Shadow: copy of every request, prediction logged, never returned. */
export async function setShadow(deploymentId, { versionId, expectedRevision, actor = "system", note }) {
  return changeDeployment(deploymentId, expectedRevision, actor, async (dep) => {
    const target = versionId == null ? null : await versionOf(dep.modelId, versionId);
    let routes;
    try {
      routes = routesForShadow(dep.routes, target);
    } catch (e) {
      throw badRequest(e.message);
    }
    return {
      routes,
      action: target ? "shadow" : "shadow_stop",
      version: target,
      note: note || (target ? `v${target.version} shadowing` : "shadow removed"),
    };
  });
}

export { HttpError, tuning };
