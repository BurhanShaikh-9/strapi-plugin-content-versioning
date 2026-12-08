"use strict";

const _ = require("lodash");
const { getService, SNAPSHOT_TABLE, ensureSnapshotsTable } = require("./utils");

module.exports = async ({ strapi }) => {
  const { actions } = getService("permissions");

  // Ensure dedicated snapshots table & DB schema exist for all versioned content types
  await ensureSnapshotsTable(strapi);
  await ensureVersionedDBSchema(strapi);

  strapi.server.router.use(
    "/content-manager",
    (ctx, next) => {
      if (ctx.method === "POST" && ctx.request.body) {
        delete ctx.request.body.vuid;
        delete ctx.request.body.versionNumber;
        delete ctx.request.body.versions;
      }

      return next();
    }
  );

  // Actions
  await actions.registerVersionsActions();

  // Hooks & Models
  registerModelsHooks();
};

const ensureVersionedDBSchema = async (strapi) => {
  const versionedModels = Object.values(strapi.contentTypes).filter((contentType) =>
    getService("content-types").isVersionedContentType(contentType)
  );

  for (const model of versionedModels) {
    const collectionName = model.collectionName;
    const attrName = _.snakeCase(model.info.singularName);

    try {
      // 1. Ensure columns exist on the content-type table
      const hasVuid = await strapi.db.connection.schema.hasColumn(collectionName, "vuid");
      if (!hasVuid) {
        await strapi.db.connection.schema.alterTable(collectionName, (table) => {
          table.string("vuid").nullable();
        });
      }

      const hasVersionNumber = await strapi.db.connection.schema.hasColumn(collectionName, "version_number");
      if (!hasVersionNumber) {
        await strapi.db.connection.schema.alterTable(collectionName, (table) => {
          table.integer("version_number").defaultTo(1);
        });
      }

      const hasVersionComment = await strapi.db.connection.schema.hasColumn(collectionName, "version_comment");
      if (!hasVersionComment) {
        await strapi.db.connection.schema.alterTable(collectionName, (table) => {
          table.string("version_comment").nullable();
        });
      }

      const hasIsVisibleInListView = await strapi.db.connection.schema.hasColumn(collectionName, "is_visible_in_list_view");
      if (!hasIsVisibleInListView) {
        await strapi.db.connection.schema.alterTable(collectionName, (table) => {
          table.boolean("is_visible_in_list_view").defaultTo(true);
        });
      }

      const hasVersionData = await strapi.db.connection.schema.hasColumn(collectionName, "version_data");
      if (!hasVersionData) {
        await strapi.db.connection.schema.alterTable(collectionName, (table) => {
          table.json("version_data").nullable();
        });
      }

      // Update null values for existing records using cross-database Knex queries
      await strapi.db
        .connection(collectionName)
        .whereNull("is_visible_in_list_view")
        .update({ is_visible_in_list_view: true });

      await strapi.db
        .connection(collectionName)
        .whereNull("version_number")
        .update({ version_number: 1 });

      // Migrate legacy snapshot rows (is_visible_in_list_view = false or document_id IS NULL) out of content-type table
      const legacyRows = await strapi.db
        .connection(collectionName)
        .where(function () {
          this.where("is_visible_in_list_view", false).orWhereNull("document_id");
        })
        .select("*");

      if (legacyRows && legacyRows.length > 0) {
        for (const row of legacyRows) {
          if (row.vuid && row.version_data) {
            const serialized =
              typeof row.version_data === "string"
                ? row.version_data
                : JSON.stringify(row.version_data);
            await strapi.db.connection(SNAPSHOT_TABLE).insert({
              content_type_uid: model.uid,
              document_id: row.document_id || null,
              vuid: row.vuid,
              locale: row.locale || null,
              version_number: Number(row.version_number || 1),
              version_comment: row.version_comment || null,
              version_data: serialized,
              created_by_id: row.created_by_id || null,
              updated_by_id: row.updated_by_id || null,
              created_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
              updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString(),
            });
          }
        }
        await strapi.db
          .connection(collectionName)
          .where(function () {
            this.where("is_visible_in_list_view", false).orWhereNull("document_id");
          })
          .del();
      }

      // Enforce single documentId on Single Types (clean up any stale duplicate document_ids)
      if (model.kind === "singleType") {
        const latestRow = await strapi.db
          .connection(collectionName)
          .whereNotNull("document_id")
          .orderByRaw("published_at DESC NULLS LAST, updated_at DESC NULLS LAST, id DESC")
          .first();
        if (latestRow?.document_id) {
          await strapi.db
            .connection(collectionName)
            .whereNot("document_id", latestRow.document_id)
            .del();
        }
      }

      // 2. Ensure relation link tables exist (both _lnk and _links for compatibility)
      const linkTableNames = [
        `${collectionName}_versions_lnk`,
        `${collectionName}_versions_links`
      ];

      for (const linkTableName of linkTableNames) {
        const hasLinkTable = await strapi.db.connection.schema.hasTable(linkTableName);
        if (!hasLinkTable) {
          await strapi.db.connection.schema.createTable(linkTableName, (table) => {
            table.increments("id");
            table.integer(`${attrName}_id`).nullable();
            table.integer(`inv_${attrName}_id`).nullable();
            table.integer(`${attrName}_ord`).nullable();
          });
        }
      }
    } catch (err) {
      strapi.log.warn(`[content-versioning] Schema ensure notice for ${collectionName}: ${err.message}`);
    }
  }
};

const registerModelsHooks = () => {
  const versionedModelUIDs = Object.values(strapi.contentTypes)
    .filter((contentType) =>
      getService("content-types").isVersionedContentType(contentType)
    )
    .map((contentType) => contentType.uid);

  if (versionedModelUIDs.length > 0) {
    strapi.db.lifecycles.subscribe({
      models: versionedModelUIDs,
      async beforeCreate(event) {
        await getService("lifecycles").beforeCreate(event);
      },
      async beforeUpdate(event) {
        await getService("lifecycles").beforeUpdate(event);
      },
      async beforeDelete(event) {
        await getService("lifecycles").beforeDelete(event);
      },
    });
  }
};
