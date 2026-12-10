import { createHash } from "node:crypto";
import { tuning } from "./config.js";

/**
 * Route arithmetic for a deployment. Pure functions, no database: the smoke
 * test covers every rule here without a cluster.
 *
 * A deployment holds routes:
 *   { versionId, version, weight, mode: "primary" | "canary" | "shadow" }
 *
 *   primary  the version in production; answers (total - canary weight)
 *   canary   a second version answering a small share of requests
 *   shadow   gets a copy of every request, never answers; weight is always 0
 *
 * The routes ARE the deployment state. There is no separate "stage" field on
 * versions that has to agree with them: "which version is in production" is
 * answered by reading one document, and changing it is one atomic update.
 */

export const MODES = ["primary", "canary", "shadow"];
const idStr = (v) => (v == null ? null : String(v));
const isLive = (r) => r.mode === "primary" || r.mode === "canary";

/**
 * @returns {string[]} problems; empty means valid
 */
export function validateRoutes(routes) {
  const errors = [];
  if (!Array.isArray(routes)) return ["routes must be an array"];

  const seen = new Set();
  const count = { primary: 0, canary: 0, shadow: 0 };
  let liveSum = 0;

  for (const r of routes) {
    const id = idStr(r?.versionId);
    if (!id) errors.push("every route needs a versionId");
    if (seen.has(id)) errors.push(`version ${id} appears twice`);
    seen.add(id);

    if (!MODES.includes(r?.mode)) {
      errors.push(`unknown mode "${r?.mode}"`);
      continue;
    }
    count[r.mode]++;
    if (r.mode === "shadow") {
      if (r.weight !== 0) errors.push("shadow routes carry weight 0");
    } else {
      if (!Number.isInteger(r.weight) || r.weight < 0 || r.weight > tuning.totalWeight) {
        errors.push(`weight must be an integer in [0, ${tuning.totalWeight}]`);
      }
      liveSum += r.weight;
    }
  }

  for (const m of MODES) if (count[m] > 1) errors.push(`at most one ${m} route`);
  if (count.canary && !count.primary) errors.push("a canary needs a primary");
  if (count.shadow && !count.primary) errors.push("a shadow needs a primary");
  if (count.primary && liveSum !== tuning.totalWeight) {
    errors.push(`primary + canary weights sum to ${liveSum}, expected ${tuning.totalWeight}`);
  }
  return errors;
}

export const liveRoutes = (routes = []) => routes.filter(isLive);
export const primaryRoute = (routes = []) => routes.find((r) => r.mode === "primary") || null;
export const canaryRoute = (routes = []) => routes.find((r) => r.mode === "canary") || null;
export const shadowRoute = (routes = []) => routes.find((r) => r.mode === "shadow") || null;

const route = (v, weight, mode) => ({ versionId: v._id, version: v.version, weight, mode });

/**
 * Full rollout. The canary (if any) is dropped; a shadow survives unless it
 * IS the version being promoted.
 */
export function routesForPromotion(current, target) {
  const routes = [route(target, tuning.totalWeight, "primary")];
  const shadow = shadowRoute(current);
  if (shadow && idStr(shadow.versionId) !== idStr(target._id)) routes.push(shadow);
  return routes;
}

/**
 * The primary keeps (total - weight), the canary gets weight. weight 0
 * removes the canary. A canary is never allowed to reach 100%: see
 * maxCanaryWeight -- finishing a rollout is a promotion.
 */
export function routesForCanary(current, target, weight) {
  if (!Number.isInteger(weight) || weight < 0 || weight > tuning.maxCanaryWeight) {
    throw new RangeError(
      `canary weight must be an integer in [0, ${tuning.maxCanaryWeight}] basis points`,
    );
  }
  const primary = primaryRoute(current);
  if (!primary) throw new RangeError("no primary yet: promote a version before starting a canary");
  if (target && idStr(target._id) === idStr(primary.versionId)) {
    throw new RangeError("the primary cannot be its own canary");
  }
  const shadow = shadowRoute(current);
  const routes =
    weight === 0
      ? [{ ...primary, weight: tuning.totalWeight }]
      : [{ ...primary, weight: tuning.totalWeight - weight }, route(target, weight, "canary")];
  if (shadow && (!target || idStr(shadow.versionId) !== idStr(target._id))) routes.push(shadow);
  return routes;
}

/** Replaces the shadow route. target null removes it. */
export function routesForShadow(current, target) {
  const live = liveRoutes(current);
  if (target == null) return live;
  if (live.length === 0) throw new RangeError("nothing to shadow: no primary yet");
  if (live.some((r) => idStr(r.versionId) === idStr(target._id))) {
    throw new RangeError("a version cannot shadow itself: it is already live");
  }
  return [...live, route(target, 0, "shadow")];
}

/**
 * The role each version plays in a deployment, for display:
 * production (primary) | canary | shadow | previous (what rollback restores) | null
 */
export function roleIn(deployment, versionId) {
  const id = idStr(versionId);
  const r = (deployment?.routes || []).find((x) => idStr(x.versionId) === id);
  if (r) return r.mode === "primary" ? "production" : r.mode;
  if (idStr(deployment?.previous?.versionId) === id) return "previous";
  return null;
}

/**
 * Deterministic, stateless assignment: the same routing key always lands in
 * the same bucket on every node, in every process, in every language.
 *
 * The Python serving node implements the same function (python/serving/routing.py)
 * and the smoke tests on both sides pin the same vectors. If they ever
 * disagree, a user flips between versions depending on which pod answers --
 * and nothing errors, which is why the vectors are pinned.
 *
 * Salted with the deployment id so two experiments running at once do not
 * put the same users in the same bucket.
 */
export function bucketFor(deploymentId, routingKey) {
  const digest = createHash("sha256").update(`${deploymentId}:${routingKey}`).digest();
  return Number(digest.readBigUInt64BE(0) % BigInt(tuning.totalWeight));
}

export function pickRoute(deployment, routingKey) {
  const bucket = bucketFor(deployment._id, routingKey);
  let acc = 0;
  for (const r of liveRoutes(deployment.routes)) {
    acc += r.weight;
    if (bucket < acc) return r;
  }
  return null;
}
