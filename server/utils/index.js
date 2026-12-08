"use strict";

const { env } = require("@strapi/utils");
const pluginId = require("../pluginId");

const getCoreStore = () => {
  return strapi.store({ type: "plugin", name: pluginId });
};

// retrieve a local service
const getService = (name) => {
  return strapi.plugin(pluginId).service(name);
};

const isLocalizedContentType = (model) => {
  return strapi
    .plugin("i18n")
    ?.service("content-types")
    ?.isLocalizedContentType(model);
};

const getLatestRawQuery = (model, vuid) => {
  let rawQuery;

  if (isLocalizedContentType(model)) {
    rawQuery = `SELECT a.id, a.locale, a.version_number, a.published_at
      FROM ${model.collectionName} a WHERE NOT EXISTS (
      SELECT 1 FROM ${model.collectionName} WHERE locale=a.locale AND vuid=a.vuid AND`;
  } else {
    rawQuery = `SELECT a.id, a.version_number, a.published_at
      FROM ${model.collectionName} a WHERE NOT EXISTS (
      SELECT 1 FROM ${model.collectionName} WHERE vuid=a.vuid AND`;
  }

  rawQuery += ` (
    CASE WHEN a.published_at is null THEN (
      published_at is not null OR version_number > a.version_number
   )
   ELSE published_at is not null AND version_number > a.version_number
   END
   )
 )`;

  if (vuid) {
    rawQuery += ` AND vuid = '${vuid}'`;
  }

  return rawQuery;
};

const getLatestValueByDB = (latest) => {
  const db = env("DATABASE_CLIENT");
  switch (db) {
    case "postgres":
      return latest.rows;
    case "mysql":
      return latest[0];
    case "mysql2":
      return latest[0];
    default:
      return latest;
  }
};

const buildDeepPopulate = (strapiInstance, modelUid, depth = 0) => {
  if (depth > 5) return true;
  const m = strapiInstance.getModel(modelUid);
  if (!m) return true;
  const pop = {};
  for (const [k, a] of Object.entries(m.attributes || {})) {
    if (a.type === "component") {
      const nested = buildDeepPopulate(strapiInstance, a.component, depth + 1);
      pop[k] = { populate: typeof nested === "object" && Object.keys(nested || {}).length > 0 ? nested : "*" };
    } else if (a.type === "dynamiczone") {
      const on = {};
      for (const compUid of a.components || []) {
        const nested = buildDeepPopulate(strapiInstance, compUid, depth + 1);
        on[compUid] = { populate: typeof nested === "object" && Object.keys(nested || {}).length > 0 ? nested : "*" };
      }
      pop[k] = { on };
    } else if (a.type === "media" || a.type === "relation") {
      pop[k] = true;
    }
  }
  return pop;
};

const reconcileComponentTree = (strapiInstance, modelUid, incoming, existing) => {
  if (!incoming || typeof incoming !== "object" || !modelUid) return;
  const model = strapiInstance.getModel(modelUid);
  if (!model) return;

  for (const [key, attr] of Object.entries(model.attributes || {})) {
    if (!(key in incoming) || incoming[key] === undefined || incoming[key] === null) {
      continue;
    }

    if (attr.type === "component") {
      const compUid = attr.component;
      const existingVal = existing ? existing[key] : null;

      if (attr.repeatable || Array.isArray(incoming[key])) {
        const existingList = Array.isArray(existingVal)
          ? existingVal
          : existingVal
            ? [existingVal]
            : [];
        const incomingList = Array.isArray(incoming[key]) ? incoming[key] : [incoming[key]];

        for (const item of incomingList) {
          if (!item || typeof item !== "object") continue;
          const hasId = item.id !== undefined && item.id !== null;
          const matched = hasId
            ? existingList.find((e) => e && String(e.id) === String(item.id))
            : null;
          if (!matched) {
            delete item.id;
            delete item._id;
          }
          reconcileComponentTree(strapiInstance, compUid, item, matched || null);
        }
      } else if (typeof incoming[key] === "object") {
        const item = incoming[key];
        const hasId = item.id !== undefined && item.id !== null;
        const matched =
          hasId && existingVal && typeof existingVal === "object" && String(existingVal.id) === String(item.id)
            ? existingVal
            : null;
        if (!matched) {
          delete item.id;
          delete item._id;
        }
        reconcileComponentTree(strapiInstance, compUid, item, matched);
      }
    } else if (attr.type === "dynamiczone" && Array.isArray(incoming[key])) {
      const existingList = Array.isArray(existing?.[key]) ? existing[key] : [];
      for (const item of incoming[key]) {
        if (!item || typeof item !== "object" || !item.__component) continue;
        const hasId = item.id !== undefined && item.id !== null;
        const matched = hasId
          ? existingList.find(
              (e) => e && e.__component === item.__component && String(e.id) === String(item.id)
            )
          : null;
        if (!matched) {
          delete item.id;
          delete item._id;
        }
        reconcileComponentTree(strapiInstance, item.__component, item, matched || null);
      }
    }
  }
};

const sanitizeComponentIdsForEntity = async (strapiInstance, uid, documentId, data, params = {}) => {
  if (!data || typeof data !== "object" || !uid || !documentId) return data;

  const status = params.status || "draft";
  const locale = params.locale;
  const populate = buildDeepPopulate(strapiInstance, uid);

  let currentDoc = null;
  try {
    currentDoc = await strapiInstance.documents(uid).findOne({
      documentId,
      status,
      ...(locale ? { locale } : {}),
      populate,
    });
  } catch (e) {
    // ignore and fallback
  }

  if (!currentDoc && status !== "published") {
    try {
      currentDoc = await strapiInstance.documents(uid).findOne({
        documentId,
        status: "published",
        ...(locale ? { locale } : {}),
        populate,
      });
    } catch (e) {
      // ignore
    }
  }

  reconcileComponentTree(strapiInstance, uid, data, currentDoc);
  return data;
};

const SNAPSHOT_TABLE = "content_versioning_snapshots";

const safeJsonParse = (val) => {
  if (!val) return null;
  if (typeof val === "object") return val;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch (e) {
      return null;
    }
  }
  return null;
};

const ensureSnapshotsTable = async (strapiInstance) => {
  const schema = strapiInstance.db.connection.schema;
  const exists = await schema.hasTable(SNAPSHOT_TABLE);
  if (!exists) {
    await schema.createTable(SNAPSHOT_TABLE, (table) => {
      table.increments("id").primary();
      table.string("content_type_uid").notNullable().index();
      table.string("document_id").nullable().index();
      table.string("vuid").notNullable().index();
      table.string("locale").nullable();
      table.integer("version_number").notNullable().defaultTo(1);
      table.string("version_comment").nullable();
      table.text("version_data").nullable();
      table.integer("created_by_id").nullable();
      table.integer("updated_by_id").nullable();
      table.string("created_at").nullable();
      table.string("updated_at").nullable();
    });
  }
};

const mapSnapshotRow = (row) => {
  if (!row) return null;
  return {
    id: row.id,
    contentTypeUid: row.content_type_uid,
    documentId: row.document_id,
    vuid: row.vuid,
    locale: row.locale,
    versionNumber: Number(row.version_number || 1),
    versionComment: row.version_comment,
    versionData: safeJsonParse(row.version_data),
    createdById: row.created_by_id,
    updatedById: row.updated_by_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    isVisibleInListView: false,
    isSnapshotRecord: true,
  };
};

module.exports = {
  SNAPSHOT_TABLE,
  safeJsonParse,
  ensureSnapshotsTable,
  mapSnapshotRow,
  getLatestValueByDB,
  getService,
  getCoreStore,
  getLatestRawQuery,
  isLocalizedContentType,
  buildDeepPopulate,
  sanitizeComponentIdsForEntity,
};
