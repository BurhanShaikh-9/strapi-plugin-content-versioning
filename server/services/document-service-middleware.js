"use strict";

const { v4: uuid } = require("uuid");
const {
  getService,
  buildDeepPopulate,
  sanitizeComponentIdsForEntity,
  SNAPSHOT_TABLE,
} = require("../utils");
const _ = require("lodash");

module.exports = ({ strapi }) => {
  const findActiveRecord = async (uid, docId, populate = []) => {
    if (!docId) return null;
    return (
      (await strapi.db.query(uid).findOne({
        where: { documentId: docId, publishedAt: null, isVisibleInListView: true },
        populate,
      })) ||
      (await strapi.db.query(uid).findOne({
        where: { documentId: docId, isVisibleInListView: true },
        populate,
      })) ||
      (await strapi.db.query(uid).findOne({
        where: { documentId: docId },
        populate,
      })) ||
      (await strapi.db.query(uid).findOne({
        where: { id: docId },
        populate,
      }))
    );
  };

  return async (context, next) => {
    let nextCalled = false;
    const safeNext = async () => {
      if (nextCalled) return;
      nextCalled = true;
      return await next();
    };

    try {
      const { isVersionedContentType } = getService("content-types");
      const model = strapi.getModel(context.uid);

      if (!model || !isVersionedContentType(model)) {
        return await safeNext();
      }

      // Filter read operations so historic snapshots (isVisibleInListView: false or documentId: null) never leak into CM or API reads
      if (["findMany", "findPage", "findOne", "findFirst", "count"].includes(context.action)) {
        if (!context.params?._includeSnapshots) {
          const existingFilters = context.params?.filters;
          const visibilityFilter = {
            $and: [
              { isVisibleInListView: { $ne: false } },
              { documentId: { $notNull: true } },
            ],
          };
          context.params = {
            ...context.params,
            filters: existingFilters
              ? { $and: [existingFilters, visibilityFilter] }
              : visibilityFilter,
          };
        }
        return await safeNext();
      }

      // Clean up orphaned historic snapshots when a document is deleted
      if (context.action === "delete") {
        const docId = context.params?.documentId || context.params?.id || context.params?.where?.documentId;
        const target = await findActiveRecord(context.uid, docId);
        const result = await safeNext();
        if (target?.vuid) {
          try {
            const remainingActive = await strapi.db.query(context.uid).count({
              where: { vuid: target.vuid, isVisibleInListView: true },
            });
            if (remainingActive === 0) {
              await strapi.db
                .connection(SNAPSHOT_TABLE)
                .where({ content_type_uid: context.uid, vuid: target.vuid })
                .del();
            }
          } catch (delErr) {
            strapi.log.warn(`[content-versioning delete cleanup notice]: ${delErr.message}`);
          }
        }
        return result;
      }

      // Intercept clone operation to give the duplicated document its own fresh vuid & version 1
      if (context.action === "clone") {
        const freshVuid = uuid();
        if (!context.params.data) {
          context.params.data = {};
        }
        context.params.data.vuid = freshVuid;
        context.params.data.versionNumber = 1;
        context.params.data.isVisibleInListView = true;

        const result = await safeNext();

        // Ensure newly cloned document rows in DB get the fresh vuid & version 1
        const clonedDocId =
          result?.documentId ||
          (result?.entries && result.entries[0]?.documentId) ||
          result?.id;

        if (clonedDocId) {
          setImmediate(async () => {
            try {
              await strapi.db.query(context.uid).updateMany({
                where: {
                  $or: [
                    { documentId: clonedDocId },
                    { id: Number(clonedDocId) || 0 },
                  ],
                },
                data: {
                  vuid: freshVuid,
                  versionNumber: 1,
                  isVisibleInListView: true,
                },
              });
            } catch (cloneErr) {
              strapi.log.warn(`[content-versioning clone sync error]: ${cloneErr.message}`);
            }
          });
        }
        return result;
      }

      // Intercept create operation
      if (context.action === "create") {
        const { data } = context.params;
        if (data) {
          // If creating a new document (not an extra locale for an existing document), assign fresh vuid
          const isNewDoc = !context.params.documentId;
          if (isNewDoc || !data.vuid) {
            data.vuid = uuid();
            data.versionNumber = 1;
            data.isVisibleInListView = true;
          }
        }
        const result = await safeNext();
        if (model.kind === "singleType") {
          try {
            // Ensure any stray snapshot rows (documentId: null) never remain visible in list/single-type queries
            await strapi.db.query(context.uid).updateMany({
              where: {
                documentId: null,
                isVisibleInListView: true,
              },
              data: { isVisibleInListView: false, publishedAt: null },
            });
          } catch (stErr) {
            strapi.log.warn(`[content-versioning singleType sync notice]: ${stErr.message}`);
          }
        }
        return result;
      }

      // For update operations: ensure vuid is assigned without creating new version snapshots
      if (context.action === "update") {
        const docId = context.params?.documentId || context.params?.id || context.params?.where?.documentId;
        if (docId) {
          const currentRecord = await findActiveRecord(context.uid, docId);

          if (currentRecord) {
            let recordVuid = currentRecord.vuid || (context.params.data && context.params.data.vuid);
            if (!recordVuid) {
              recordVuid = uuid();
              await strapi.db.query(context.uid).update({
                where: { id: currentRecord.id },
                data: { vuid: recordVuid, versionNumber: 1, isVisibleInListView: true },
              });
            }
            if (context.params.data) {
              context.params.data.vuid = recordVuid;
              await sanitizeComponentIdsForEntity(
                strapi,
                context.uid,
                currentRecord.documentId || docId,
                context.params.data,
                context.params
              );
            }
          }
        }
        return await safeNext();
      }

      // Intercept publish operation to snapshot previous version & increment version number
      if (context.action === "publish" || context.params?.createVersion) {
        const docId = context.params?.documentId || context.params?.id || context.params?.where?.documentId;
        const currentRecord = await findActiveRecord(context.uid, docId, ["createdBy", "updatedBy"]);

        if (currentRecord && !context.params?.doNotCreateVersion) {
          let recordVuid = currentRecord.vuid || (context.params.data && context.params.data.vuid);
          if (!recordVuid) {
            recordVuid = uuid();
            await strapi.db.query(context.uid).update({
              where: { id: currentRecord.id },
              data: { vuid: recordVuid, versionNumber: 1, isVisibleInListView: true },
            });
          }

          if (context.params.data) {
            context.params.data.vuid = recordVuid;
            await sanitizeComponentIdsForEntity(
              strapi,
              context.uid,
              currentRecord.documentId || docId,
              context.params.data,
              context.params
            );
          }

          // Check if this document already has an active published record in the database
          let existingPublished = null;
          if (currentRecord.documentId) {
            existingPublished = await strapi.db.query(context.uid).findOne({
              where: {
                documentId: currentRecord.documentId,
                publishedAt: { $notNull: true },
                isVisibleInListView: true,
              },
            });
          } else if (recordVuid) {
            existingPublished = await strapi.db.query(context.uid).findOne({
              where: {
                vuid: recordVuid,
                publishedAt: { $notNull: true },
                isVisibleInListView: true,
              },
            });
          }

          const isInitialPublish = !existingPublished;
          let nextVer = 1;

          if (!isInitialPublish) {
            // Fetch existing historic snapshots for this vuid from dedicated snapshots table
            const historicSnapshots = await strapi.db
              .connection(SNAPSHOT_TABLE)
              .where({ content_type_uid: context.uid, vuid: recordVuid })
              .select("id", "version_number");

            const highestSnapshotNum =
              _.max((historicSnapshots || []).map((s) => Number(s.version_number || 0))) || 0;
            const currentActiveNum = Number(currentRecord.versionNumber || 1);

            const newSnapshotVer = Math.max(highestSnapshotNum + 1, currentActiveNum);
            nextVer = Math.min(newSnapshotVer + 1, 10);

            // Create historic snapshot row in dedicated snapshots table (never inside content-type table)
            try {
              let fullDocument = null;
              try {
                const deepPop = buildDeepPopulate(strapi, context.uid);
                fullDocument = await strapi.documents(context.uid).findOne({
                  documentId: currentRecord.documentId,
                  status: "published",
                  populate: deepPop,
                  ...(currentRecord.locale ? { locale: currentRecord.locale } : {}),
                });
              } catch (docErr) {
                try {
                  const deepPop = buildDeepPopulate(strapi, context.uid);
                  fullDocument = await strapi.documents(context.uid).findOne({
                    documentId: currentRecord.documentId,
                    status: "draft",
                    populate: deepPop,
                    ...(currentRecord.locale ? { locale: currentRecord.locale } : {}),
                  });
                } catch (err2) {
                  fullDocument = currentRecord;
                }
              }

              const nowIso = new Date().toISOString();
              await strapi.db.connection(SNAPSHOT_TABLE).insert({
                content_type_uid: context.uid,
                document_id: currentRecord.documentId || null,
                vuid: recordVuid,
                locale: currentRecord.locale || null,
                version_number: newSnapshotVer,
                version_comment: currentRecord.versionComment || null,
                version_data: JSON.stringify(fullDocument || currentRecord),
                created_by_id: currentRecord.createdBy?.id || null,
                updated_by_id: currentRecord.updatedBy?.id || null,
                created_at: nowIso,
                updated_at: nowIso,
              });

              // Enforce maximum revisions limit (10 total: max 9 historic snapshots + 1 current active)
              const MAX_HISTORIC_SNAPSHOTS = 9;
              const allSnapshots = await strapi.db
                .connection(SNAPSHOT_TABLE)
                .where({ content_type_uid: context.uid, vuid: recordVuid })
                .orderBy([
                  { column: "created_at", order: "asc" },
                  { column: "id", order: "asc" },
                ])
                .select("id", "version_number");

              if (allSnapshots && allSnapshots.length > MAX_HISTORIC_SNAPSHOTS) {
                const toPurgeIds = allSnapshots
                  .slice(0, allSnapshots.length - MAX_HISTORIC_SNAPSHOTS)
                  .map((s) => s.id);
                await strapi.db.connection(SNAPSHOT_TABLE).whereIn("id", toPurgeIds).del();
              }

              // Renumber remaining historic snapshots sequentially 1..9
              const remainingSnapshots = await strapi.db
                .connection(SNAPSHOT_TABLE)
                .where({ content_type_uid: context.uid, vuid: recordVuid })
                .orderBy([
                  { column: "created_at", order: "asc" },
                  { column: "id", order: "asc" },
                ])
                .select("id", "version_number");

              for (let i = 0; i < remainingSnapshots.length; i++) {
                if (Number(remainingSnapshots[i].version_number) !== i + 1) {
                  await strapi.db
                    .connection(SNAPSHOT_TABLE)
                    .where({ id: remainingSnapshots[i].id })
                    .update({ version_number: i + 1 });
                }
              }

              nextVer = Math.min(remainingSnapshots.length + 1, 10);
            } catch (snapErr) {
              strapi.log.warn(`[versioning snapshot notice]: ${snapErr.message}`);
            }
          }

          if (!context.params.data) {
            context.params.data = {};
          }
          context.params.data.versionNumber = nextVer;
          context.params.data.vuid = recordVuid;
          context.params.data.isVisibleInListView = true;

          // Before publish, synchronize nextVer and vuid ONLY on the active draft row (never touch snapshot rows)
          try {
            await strapi.db.query(context.uid).updateMany({
              where: {
                documentId: currentRecord.documentId || docId,
                publishedAt: null,
                isVisibleInListView: true,
              },
              data: {
                versionNumber: nextVer,
                vuid: recordVuid,
                isVisibleInListView: true,
              },
            });
          } catch (syncErr) {
            strapi.log.warn(`[content-versioning draft sync notice]: ${syncErr.message}`);
          }

          const result = await safeNext();
          return result;
        }
      }

      return await safeNext();
    } catch (err) {
      strapi.log.error(`[content-versioning middleware error]: ${err.message}`, err);
      if (!nextCalled) {
        return await safeNext();
      }
      throw err;
    }
  };
};
