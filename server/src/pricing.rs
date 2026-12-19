use crate::{
    adapter::Adapter,
    api::Principal,
    db,
    diagnostics::{Operation, runtime_event},
    providers::{self, Error, Protocol},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool, types::Json};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rate {
    input: f64,
    output: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_read: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_write: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning: Option<f64>,
}
impl Rate {
    fn valid(&self) -> bool {
        [
            Some(self.input),
            Some(self.output),
            self.cache_read,
            self.cache_write,
            self.reasoning,
        ]
        .into_iter()
        .flatten()
        .all(|v| v.is_finite() && v >= 0.)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Tier {
    size: u64,
    #[serde(flatten)]
    rates: Rate,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Rates {
    #[serde(flatten)]
    rates: Rate,
    #[serde(default)]
    tiers: Vec<Tier>,
}
impl Rates {
    fn validate(&self) -> Result<(), Error> {
        if !self.rates.valid()
            || self.tiers.len() > 64
            || self
                .tiers
                .iter()
                .any(|t| t.size > 9_007_199_254_740_991 || !t.rates.valid())
            || self
                .tiers
                .windows(2)
                .any(|rows| rows[0].size >= rows[1].size)
        {
            return Err(Error("invalid-price"));
        }
        Ok(())
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Quote {
    catalog_provider: String,
    catalog_model: String,
    fetched_at: i64,
    rates: Rates,
}
fn catalog_ids(provider: &str, model: &str) -> Result<(), Error> {
    for id in [provider, model] {
        if id.is_empty()
            || id.len() > 200
            || !id
                .bytes()
                .all(|v| v.is_ascii_alphanumeric() || b"_.:@/+-".contains(&v))
        {
            return Err(Error("invalid-input"));
        }
    }
    Ok(())
}

impl Quote {
    fn validate(&self) -> Result<(), Error> {
        catalog_ids(&self.catalog_provider, &self.catalog_model)?;
        if self.fetched_at <= 0 {
            return Err(Error("invalid-price"));
        }
        self.rates.validate()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Source {
    #[serde(rename = "models.dev")]
    Catalog,
    Manual,
    Override,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Price {
    source: Source,
    revision: i64,
    rates: Rates,
}
#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    connection_id: String,
    destination_revision: i64,
    model: String,
    revision: i64,
    catalog: Option<Json<Quote>>,
    custom: Option<Json<Rates>>,
}
impl Row {
    fn price(&self) -> Result<Price, Error> {
        if self.destination_revision <= 0 || self.revision < self.destination_revision {
            return Err(Error("invalid-price"));
        }
        if let Some(quote) = &self.catalog {
            quote.validate()?;
        }
        let (source, rates) = match (&self.catalog, &self.custom) {
            (Some(_), Some(custom)) => (Source::Override, &custom.0),
            (None, Some(custom)) => (Source::Manual, &custom.0),
            (Some(quote), None) => (Source::Catalog, &quote.rates),
            (None, None) => return Err(Error("invalid-price")),
        };
        rates.validate()?;
        Ok(Price {
            source,
            rates: rates.clone(),
            revision: self.revision,
        })
    }
}

pub async fn read(db: &mut SqliteConnection) -> Result<Vec<Value>, Error> {
    sqlx::query_as::<_, Row>("SELECT p.* FROM model_prices p JOIN provider_connections c
        ON p.connection_id=c.id AND p.destination_revision=c.destination_revision ORDER BY p.model")
        .fetch_all(db).await?.into_iter().map(|row| {
            let price = row.price()?;
            Ok(json!({"connectionId": row.connection_id, "destinationRevision": row.destination_revision,
                "model": row.model, "catalog": row.catalog, "price": price}))
        }).collect()
}
async fn row(
    db: &mut SqliteConnection,
    id: &str,
    rev: i64,
    model: &str,
) -> Result<Option<Row>, Error> {
    Ok(sqlx::query_as(
        "SELECT * FROM model_prices WHERE connection_id=? AND destination_revision=? AND model=?",
    )
    .bind(id)
    .bind(rev)
    .bind(model)
    .fetch_optional(db)
    .await?)
}

pub async fn for_binding(
    db: &mut SqliteConnection,
    b: &providers::Binding,
) -> Result<Price, Error> {
    row(db, &b.connection_id, b.destination_revision, &b.model)
        .await?
        .ok_or(Error("price-required"))?
        .price()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lookup {
    connection_id: Uuid,
    model: String,
    catalog_provider: String,
    catalog_model: String,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Response {
    Found { rates: Rates },
    Failed { reason: String },
}

pub async fn lookup(
    pool: &SqlitePool,
    portable: Option<&crate::portable::Host>,
    principal: &Principal,
    input: Lookup,
    op: &Operation,
) -> Result<Value, Error> {
    let owner = providers::owner(principal)?;
    let mut tx = pool.begin().await?;
    let s = providers::state(&mut tx).await?;
    let c = providers::connection(&mut tx, &input.connection_id.to_string()).await?;
    providers::model_id(&input.model)?;
    catalog_ids(&input.catalog_provider, &input.catalog_model)?;
    if s.paused {
        return Err(Error("paused"));
    }
    if c.protocol == Protocol::ChatCompletions {
        return Err(Error("invalid-input"));
    }
    tx.commit().await?;
    let result = async {
        let response:Response = Adapter::configured().ok_or(Error("runner-offline"))?
            .call("pricing",Some(&json!({"catalogProvider":input.catalog_provider,"catalogModel":input.catalog_model,"operationId":op.id}))).await?;
        match response {
            Response::Found { rates } => { rates.validate()?; Ok(rates) }
            Response::Failed { reason } if reason == "no-catalog-price" => Err(Error("no-catalog-price")),
            Response::Failed { .. } => Err(Error("catalog-unavailable")),
        }
    }.await;
    let rates = result.inspect_err(|e| {
        let labels = pricing_labels(portable, &input.model, Some((&input.catalog_provider, &input.catalog_model)));
        runtime_event!(op,tracing::Level::WARN,event="pricing.lookup",adapter="openai",operationId=%op.id,ownerId=owner,companyId=%s.company_id,
            connectionId=%c.id,destinationRevision=c.destination_revision,model=labels.model,catalogProvider=labels.provider,
            catalogModel=labels.catalog,omittedModelCount=labels.omitted,reason=e.0,outcome="failed");
    })?;
    let quote = Quote {
        catalog_provider: input.catalog_provider,
        catalog_model: input.catalog_model,
        fetched_at: db::now(),
        rates,
    };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let current = providers::state(&mut tx).await?;
    if current.paused
        || current.installation_id != s.installation_id
        || current.revision != s.revision
    {
        return Err(Error("stale-revision"));
    }
    let quote_id = Uuid::new_v4();
    sqlx::query("INSERT INTO price_previews VALUES(?,?,?,?,?) ON CONFLICT(connection_id,destination_revision,model)
        DO UPDATE SET quote_id=excluded.quote_id, quote=excluded.quote")
        .bind(&c.id).bind(c.destination_revision).bind(&input.model).bind(quote_id.to_string()).bind(Json(&quote))
        .execute(&mut *tx).await?;
    tx.commit().await?;
    let labels = pricing_labels(
        portable,
        &input.model,
        Some((&quote.catalog_provider, &quote.catalog_model)),
    );
    runtime_event!(op,tracing::Level::INFO,event="pricing.lookup",adapter="openai",operationId=%op.id,ownerId=owner,companyId=%s.company_id,
        connectionId=%c.id,destinationRevision=c.destination_revision,model=labels.model,catalogProvider=labels.provider,
        catalogModel=labels.catalog,omittedModelCount=labels.omitted,rates=%json!(quote.rates),outcome="preview");
    Ok(json!({"quoteId":quote_id,"catalog":quote}))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edit {
    connection_id: Uuid,
    model: String,
    quote_id: Option<Uuid>,
    rates: Option<Rates>,
    #[serde(default)]
    reset: bool,
}

struct PricingLabels<'a> {
    model: Option<&'a str>,
    provider: Option<&'a str>,
    catalog: Option<&'a str>,
    omitted: u8,
}
fn pricing_labels<'a>(
    host: Option<&crate::portable::Host>,
    model: &'a str,
    quote: Option<(&'a str, &'a str)>,
) -> PricingLabels<'a> {
    let (provider, catalog) = quote.unzip();
    let [model, safe_provider, safe_catalog] = host.map_or([None; 3], |host| {
        host.diagnostic_fields([
            Some(model).filter(|id| providers::model_id(id).is_ok()),
            provider,
            catalog,
        ])
    });
    PricingLabels {
        model,
        provider: safe_provider,
        catalog: safe_catalog,
        omitted: u8::from(model.is_none()) + u8::from(catalog.is_some() && safe_catalog.is_none()),
    }
}

pub struct Saved {
    row: Row,
    price: Price,
}
impl Saved {
    pub fn record(
        &self,
        operation: &Operation,
        id: &str,
        owner: &str,
        company: &str,
        portable: Option<&crate::portable::Host>,
    ) {
        let row = &self.row;
        let quote = row.catalog.as_deref();
        let source = match self.price.source {
            Source::Catalog => "models.dev",
            Source::Manual => "manual",
            Source::Override => "override",
        };
        let labels = pricing_labels(
            portable,
            &row.model,
            quote.map(|q| (q.catalog_provider.as_str(), q.catalog_model.as_str())),
        );
        runtime_event!(operation,tracing::Level::INFO,event="pricing.save",adapter="openai",
            operationId=id,ownerId=owner,companyId=company,connectionId=%row.connection_id,destinationRevision=row.destination_revision,
            model=labels.model,priceRevision=self.price.revision,priceSource=source,rates=%json!(self.price.rates),
            catalogProvider=labels.provider,catalogModel=labels.catalog,omittedModelCount=labels.omitted,
            outcome="committed",committed=true);
    }
}

pub async fn save(db: &mut SqliteConnection, input: Edit, revision: i64) -> Result<Saved, Error> {
    providers::model_id(&input.model)?;
    let c = providers::connection(db, &input.connection_id.to_string()).await?;
    if c.protocol == Protocol::ChatCompletions
        || usize::from(input.quote_id.is_some())
            + usize::from(input.rates.is_some())
            + usize::from(input.reset)
            != 1
    {
        return Err(Error("invalid-price"));
    }
    let mut updated = row(db, &c.id, c.destination_revision, &input.model)
        .await?
        .unwrap_or(Row {
            connection_id: c.id,
            destination_revision: c.destination_revision,
            model: input.model,
            revision,
            catalog: None,
            custom: None,
        });
    if let Some(quote_id) = input.quote_id {
        let preview: Json<Quote> = sqlx::query_scalar("SELECT quote FROM price_previews WHERE connection_id=? AND destination_revision=? AND model=? AND quote_id=?")
            .bind(&updated.connection_id).bind(updated.destination_revision).bind(&updated.model).bind(quote_id.to_string()).fetch_optional(&mut *db)
            .await?.ok_or(Error("stale-revision"))?;
        if preview.fetched_at < db::now() - 900 {
            return Err(Error("stale-revision"));
        }
        updated.catalog = Some(preview);
    } else {
        updated.custom = input.rates.map(Json);
    }
    updated.revision = revision;
    let price = updated.price()?;
    sqlx::query("INSERT INTO model_prices VALUES(?,?,?,?,?,?) ON CONFLICT(connection_id,destination_revision,model)
        DO UPDATE SET revision=excluded.revision, catalog=excluded.catalog, custom=excluded.custom")
        .bind(&updated.connection_id).bind(updated.destination_revision).bind(&updated.model).bind(revision)
        .bind(&updated.catalog).bind(&updated.custom).execute(db).await?;
    Ok(Saved {
        row: updated,
        price,
    })
}

pub(super) async fn validate_snapshot(pool: &SqlitePool) -> Result<(), Error> {
    let revision = sqlx::query_scalar::<_, i64>("SELECT revision FROM hive_runtime")
        .fetch_one(pool)
        .await?;
    for entry in sqlx::query_as::<_, Row>("SELECT * FROM model_prices")
        .fetch_all(pool)
        .await?
    {
        providers::model_id(&entry.model)?;
        if entry.price()?.revision > revision {
            return Err(Error("invalid-price"));
        }
    }
    for (id, model, quote) in sqlx::query_as::<_, (String, String, Json<Quote>)>(
        "SELECT quote_id,model,quote FROM price_previews",
    )
    .fetch_all(pool)
    .await?
    {
        Uuid::parse_str(&id).map_err(|_| Error("invalid-price"))?;
        providers::model_id(&model)?;
        quote.validate()?;
    }
    let portable = crate::portable::active(&mut *pool.acquire().await?).await?;
    for (snapshot, saved) in sqlx::query_as::<_, (Option<Json<Price>>, i64)>(
        "SELECT config->>'$.price',config->>'$.revision' FROM runtime_attempts
         WHERE config->>'$.provider'='openai' OR config->>'$.harness' IS NOT NULL OR ?",
    )
    .bind(portable)
    .fetch_all(pool)
    .await?
    {
        if saved < 0 || saved > revision || (!portable && snapshot.is_none()) {
            return Err(Error("invalid-price"));
        }
        if let Some(snapshot) = snapshot {
            if snapshot.revision <= 0 || snapshot.revision > saved {
                return Err(Error("invalid-price"));
            }
            snapshot.rates.validate()?;
        }
    }
    Ok(())
}
