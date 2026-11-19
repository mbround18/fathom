//! Shared test support: one throwaway PostgreSQL schema per test.
//!
//! Start the shared cluster with `eval "$(scripts/keel-test-db.sh start)"`. When
//! `KEEL_TEST_DATABASE_URL` is unset, [`TestDb::new`] returns `None` and the test returns early
//! with a note, so `cargo test` passes on a machine without the cluster. Under `CI` (set and
//! non-empty) it panics instead, so CI never mistakes a skip for a pass.

#![allow(dead_code)]

use std::str::FromStr;

use keel_server::db;
use sqlx::postgres::{PgConnectOptions, PgPool, PgPoolOptions};

pub struct TestDb {
    pub schema: String,
    /// The schema owner (the migrating user).
    pub owner: PgPool,
    /// The serving pool, as `keel_app`.
    pub app: PgPool,
    pub opts: PgConnectOptions,
    admin: PgPool,
}

impl TestDb {
    /// Creates a fresh schema, migrates it and opens both pools.
    pub async fn new(test: &str) -> Option<Self> {
        Self::migrated_to(test, None).await
    }

    /// Like [`TestDb::new`], but migrates only up to and including `version`, so a test can
    /// seed rows an older schema held and then run the rest with `db::migrate`.
    pub async fn before(test: &str, version: i64) -> Option<Self> {
        Self::migrated_to(test, Some(version)).await
    }

    async fn migrated_to(test: &str, version: Option<i64>) -> Option<Self> {
        let Ok(url) = std::env::var("KEEL_TEST_DATABASE_URL") else {
            // Under CI a skip would read as a pass (spec 067 D4): fail instead.
            if std::env::var("CI").is_ok_and(|v| !v.is_empty()) {
                panic!(
                    "{test}: KEEL_TEST_DATABASE_URL is unset and CI is set; CI must run the \
                     database tests (eval \"$(scripts/keel-test-db.sh start)\")"
                );
            }
            eprintln!(
                "skipping {test}: KEEL_TEST_DATABASE_URL is unset (scripts/keel-test-db.sh start)"
            );
            return None;
        };
        let base = PgConnectOptions::from_str(&url).expect("KEEL_TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(base.clone())
            .await
            .expect("connect to the test cluster");
        let schema = format!("keel_t_{}", uuid::Uuid::now_v7().simple());
        sqlx::query(sqlx::AssertSqlSafe(format!("create schema {schema}")))
            .execute(&admin)
            .await
            .expect("create schema");
        let opts = base.options([("search_path", schema.as_str())]);
        match version {
            None => db::migrate(opts.clone()).await.expect("migrate"),
            Some(v) => {
                let pool = PgPoolOptions::new()
                    .max_connections(1)
                    .connect_with(opts.clone())
                    .await
                    .expect("migration pool");
                db::MIGRATOR
                    .run_to(v, &pool)
                    .await
                    .expect("migrate part way");
                pool.close().await;
            }
        }
        let owner = PgPoolOptions::new()
            .max_connections(2)
            .connect_with(opts.clone())
            .await
            .expect("owner pool");
        let app = db::connect(opts.clone(), 4).await.expect("app pool");
        Some(Self {
            schema,
            owner,
            app,
            opts,
            admin,
        })
    }

    /// Closes the pools and drops the schema.
    pub async fn drop(self) {
        self.app.close().await;
        self.owner.close().await;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "drop schema {} cascade",
            self.schema
        )))
        .execute(&self.admin)
        .await
        .expect("drop schema");
        self.admin.close().await;
    }
}
