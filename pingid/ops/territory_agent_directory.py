# Databricks notebook source
# MAGIC %md
# MAGIC # Genie Agent directory by Veeva CRM territory
# MAGIC
# MAGIC Sets up what the X-Page broker reads to decide which Genie Agents each user may open:
# MAGIC
# MAGIC 1. **`territory_agents`**: one row per Vault CRM territory and Genie Agent. This is the only mapping maintained by hand.
# MAGIC 2. **`my_genie_agents`**: a view that returns the Agents for the caller's active territories. It identifies the caller by
# MAGIC    the OAuth identity claim, `current_oauth_custom_identity_claim()`, which the broker sets to the user's Ping `email`.
# MAGIC
# MAGIC The broker is configured with `GENIE_AGENT_DIRECTORY_VIEW=<catalog>.<schema>.my_genie_agents`, `DBX_WAREHOUSE_ID`,
# MAGIC `IDENTITY_CLAIM_NAME=email` and `DBX_SP_OAUTH_SCOPE=genie sql`.
# MAGIC
# MAGIC **Why part of this runs through the API:** Databricks evaluates `current_oauth_custom_identity_claim()` while creating
# MAGIC any object that references it, so a notebook or SQL editor session cannot create the view
# MAGIC (`OAUTH_CUSTOM_IDENTITY_CLAIM_NOT_PROVIDED`). Step 4 creates it with a claim-bearing token for an administration service
# MAGIC principal, through the SQL Statement Execution API, then hands ownership to a human admin group.
# MAGIC
# MAGIC **Before you run it**
# MAGIC
# MAGIC - You can create a schema and table in the target catalog, and read the Vault CRM tables.
# MAGIC - A Databricks secret scope holds an administration service principal's application ID and **Databricks OAuth secret**,
# MAGIC   with read and write scopes (`all-apis`). That service principal needs SELECT on the Vault CRM tables and on
# MAGIC   `territory_agents`, and permission to create views in the target schema.
# MAGIC - The view owner (an admin group) needs SELECT on the same tables: the view reads them with its owner's rights.
# MAGIC - A SQL warehouse ID for the API calls. The broker's service principal needs Can use on the warehouse it uses.
# MAGIC
# MAGIC Run the cells in order. Steps 1 to 3 only read or create plain tables; step 4 creates the view; step 5 checks it.

# COMMAND ----------

import re
import time

import requests

dbutils.widgets.text("catalog", "", "1. Target catalog")
dbutils.widgets.text("schema", "genie_access", "2. Target schema")
dbutils.widgets.text("vault_schema", "", "3. Vault CRM catalog.schema")
dbutils.widgets.text("country", "Canada", "4. Country for the preview")
dbutils.widgets.text("warehouse_id", "", "5. SQL warehouse ID")
dbutils.widgets.text("secret_scope", "", "6. Secret scope")
dbutils.widgets.text("ddl_client_id_key", "ddl-sp-client-id", "7. Secret key: admin SP application ID")
dbutils.widgets.text("ddl_client_secret_key", "ddl-sp-oauth-secret", "8. Secret key: admin SP OAuth secret")
dbutils.widgets.text("runtime_sp_application_id", "", "9. Broker SP application ID")
dbutils.widgets.text("view_owner", "", "10. View owner (admin group)")
dbutils.widgets.text("test_email", "", "11. Test user email")
dbutils.widgets.text("extra_territory_columns", "", "12. Extra territory__v columns for the preview (comma-separated)")

IDENTIFIER = re.compile(r"^[A-Za-z0-9_]+$")
PRINCIPAL = re.compile(r"^[\w.@ -]{1,256}$")


def identifier(name):
    value = dbutils.widgets.get(name).strip()
    if not IDENTIFIER.fullmatch(value):
        raise ValueError(f"{name} must be a plain identifier (letters, digits, underscores), got {value!r}")
    return value


def principal(name):
    value = dbutils.widgets.get(name).strip()
    if not PRINCIPAL.fullmatch(value):
        raise ValueError(f"{name} is not a valid principal name: {value!r}")
    return value


catalog = identifier("catalog")
schema = identifier("schema")
vault_parts = dbutils.widgets.get("vault_schema").strip().split(".")
if len(vault_parts) != 2 or not all(IDENTIFIER.fullmatch(part) for part in vault_parts):
    raise ValueError("vault_schema must be catalog.schema")
vault = ".".join(f"`{part}`" for part in vault_parts)
target = f"`{catalog}`.`{schema}`"
mapping_table = f"{target}.`territory_agents`"
directory_view = f"{target}.`my_genie_agents`"
print(f"Mapping table: {catalog}.{schema}.territory_agents")
print(f"Directory view: {catalog}.{schema}.my_genie_agents")
print(f"Vault CRM tables: {'.'.join(vault_parts)}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## 1. Preview who holds which territory
# MAGIC
# MAGIC Active users and their active territory assignments, for one country. Use it to pick the territory names to map.

# COMMAND ----------

country = dbutils.widgets.get("country").strip()
# Custom territory fields (business unit, field force, ...) differ per Vault, so
# they are named in a widget rather than here. Each must be a plain identifier.
extra_columns = [c.strip() for c in dbutils.widgets.get("extra_territory_columns").split(",") if c.strip()]
for column in extra_columns:
    if not IDENTIFIER.fullmatch(column):
        raise ValueError(f"extra_territory_columns: {column!r} is not a plain column name")
extra_select = "".join(f"\n      t.`{column}`," for column in extra_columns)
preview = spark.sql(
    f"""
    SELECT
      lower(u.`email__sys`) AS email,
      u.`name__v` AS user_name,
      u.`profile_name__v`,
      t.`name__v` AS territory_name,{extra_select}
      t.`description__v` AS territory_description
    FROM {vault}.`user__sys` u
    JOIN {vault}.`user_territory__v` ut ON u.`id` = ut.`user__v`
    JOIN {vault}.`territory__v` t ON ut.`territory__v` = t.`id`
    WHERE u.`status__v` = 'active__v'
      AND u.`COUNTRY_NAME` = :country
      AND ut.`isactive` = true
    ORDER BY territory_name, email
    LIMIT 200
    """,
    args={"country": country},
)
display(preview)

# COMMAND ----------

# MAGIC %md
# MAGIC ### Checks on the identity
# MAGIC
# MAGIC The broker identifies users by their lowercase Ping `email`, and the view matches it to `email__sys`. Two active users
# MAGIC with the same email would share their Agents, and a user without an email gets none. Territory names must be unique,
# MAGIC because the mapping is keyed on the name.

# COMMAND ----------

identity_checks = spark.sql(
    f"""
    SELECT 'active users without an email' AS check_name, count(*) AS row_count
    FROM {vault}.`user__sys`
    WHERE `status__v` = 'active__v' AND (`email__sys` IS NULL OR trim(`email__sys`) = '')
    UNION ALL
    SELECT 'emails shared by several active users', count(*)
    FROM (
      SELECT lower(`email__sys`) FROM {vault}.`user__sys`
      WHERE `status__v` = 'active__v' AND `email__sys` IS NOT NULL
      GROUP BY lower(`email__sys`) HAVING count(*) > 1
    )
    UNION ALL
    SELECT 'territory names used by several territories', count(*)
    FROM (SELECT `name__v` FROM {vault}.`territory__v` GROUP BY `name__v` HAVING count(*) > 1)
    """
)
display(identity_checks)

# COMMAND ----------

# MAGIC %md
# MAGIC ## 2. Create the mapping table
# MAGIC
# MAGIC One row per territory and Agent. A territory can map to several Agents, and a user with several territories sees every
# MAGIC Agent any of them maps to.

# COMMAND ----------

spark.sql(f"CREATE SCHEMA IF NOT EXISTS {target} COMMENT 'Which Genie Agents each Veeva CRM user may open in the X-Page'")
spark.sql(
    f"""
    CREATE TABLE IF NOT EXISTS {mapping_table} (
      territory_name STRING NOT NULL COMMENT 'name__v of the Vault CRM territory (territory__v)',
      agent_id       STRING NOT NULL COMMENT 'Genie Agent (space) ID offered to users with this active territory'
    )
    COMMENT 'Which Genie Agents each Veeva CRM territory may open in the X-Page'
    """
)
print(f"Ready: {catalog}.{schema}.territory_agents")

# COMMAND ----------

# MAGIC %md
# MAGIC ## 3. Fill the mapping
# MAGIC
# MAGIC Edit `mapping` and run the cell. It **replaces** the whole table, so the list is the complete mapping. Take territory
# MAGIC names from step 1 and Agent IDs from each Genie Agent's URL (`/genie/rooms/<agent_id>`). Unknown territory names and
# MAGIC malformed Agent IDs stop the cell before anything is written.

# COMMAND ----------

mapping = [
    # ("<territory name, exactly as name__v>", "<Genie Agent ID>"),
]

AGENT_ID = re.compile(r"^[a-z0-9_-]{8,128}$", re.IGNORECASE)
bad_ids = [agent for _, agent in mapping if not AGENT_ID.fullmatch(agent)]
if bad_ids:
    raise ValueError(f"Malformed Agent IDs: {bad_ids}")
if not mapping:
    print("The mapping is empty: nothing written. Add rows to `mapping` and run this cell again.")
else:
    rows = spark.createDataFrame(mapping, "territory_name STRING, agent_id STRING").dropDuplicates()
    rows.createOrReplaceTempView("new_territory_agents")
    unknown = spark.sql(
        f"""
        SELECT DISTINCT n.territory_name
        FROM new_territory_agents n
        LEFT ANTI JOIN {vault}.`territory__v` t ON t.`name__v` = n.territory_name
        """
    ).collect()
    if unknown:
        raise ValueError(f"Territory names not found in territory__v: {[row.territory_name for row in unknown]}")
    rows.write.insertInto(f"{catalog}.{schema}.territory_agents", overwrite=True)
    print(f"Wrote {rows.count()} territory-to-Agent rows")

display(spark.sql(f"SELECT * FROM {mapping_table} ORDER BY territory_name, agent_id"))

# COMMAND ----------

# MAGIC %md
# MAGIC ## 4. Create the claim-scoped view
# MAGIC
# MAGIC Runs three statements with a claim-bearing token for the administration service principal:
# MAGIC
# MAGIC 1. `CREATE OR REPLACE VIEW my_genie_agents`, filtered on `current_oauth_custom_identity_claim()`
# MAGIC 2. `GRANT SELECT` on the view to the broker's service principal, its only grant in this schema
# MAGIC 3. `ALTER VIEW … OWNER TO` the admin group, so the creating service principal keeps no standing access
# MAGIC
# MAGIC To change the view later, run this step again. The administration service principal must then be able to replace a view
# MAGIC the admin group owns: make it a member of that group, or have an owner drop the view first. The mapping in step 3 can
# MAGIC change at any time without touching the view.

# COMMAND ----------

host = spark.conf.get("spark.databricks.workspaceUrl", None)
if not host:
    host = dbutils.notebook.entry_point.getDbutils().notebook().getContext().browserHostName().get()
host = f"https://{host}"
warehouse_id = dbutils.widgets.get("warehouse_id").strip()
if not re.fullmatch(r"[a-z0-9]{8,64}", warehouse_id, re.IGNORECASE):
    raise ValueError("warehouse_id is required")
scope = dbutils.widgets.get("secret_scope").strip()
runtime_sp = principal("runtime_sp_application_id")
view_owner = principal("view_owner")


def claim_token(client_id, client_secret, claim):
    """A Databricks OAuth token for a service principal, carrying an identity claim."""
    response = requests.post(
        f"{host}/oidc/v1/token",
        auth=(client_id, client_secret),
        data={"grant_type": "client_credentials", "scope": "all-apis", "custom_claim": claim},
        timeout=30,
    )
    if response.status_code != 200:
        raise RuntimeError(f"Token request failed with HTTP {response.status_code}: {response.text[:300]}")
    return response.json()["access_token"]


def run_sql(token, statement):
    """Runs one statement through the SQL Statement Execution API and returns its rows."""
    headers = {"Authorization": f"Bearer {token}"}
    response = requests.post(
        f"{host}/api/2.0/sql/statements",
        headers=headers,
        json={"warehouse_id": warehouse_id, "statement": statement, "wait_timeout": "50s", "on_wait_timeout": "CONTINUE"},
        timeout=70,
    ).json()
    while response.get("status", {}).get("state") in ("PENDING", "RUNNING"):
        time.sleep(2)
        response = requests.get(f"{host}/api/2.0/sql/statements/{response['statement_id']}", headers=headers, timeout=30).json()
    state = response.get("status", {}).get("state")
    if state != "SUCCEEDED":
        message = response.get("status", {}).get("error", {}).get("message") or response.get("message") or state
        raise RuntimeError(f"{statement.strip().splitlines()[0]} failed: {message}")
    return response.get("result", {}).get("data_array", [])


ddl_token = claim_token(
    dbutils.secrets.get(scope, dbutils.widgets.get("ddl_client_id_key")),
    dbutils.secrets.get(scope, dbutils.widgets.get("ddl_client_secret_key")),
    # Any claim satisfies view creation; this one names the purpose in the token.
    "schema-administration",
)

view_sql = f"""
CREATE OR REPLACE VIEW {directory_view}
COMMENT 'Genie Agents the caller may open, from their active Veeva CRM territories. Requires an OAuth identity claim: the lowercase email of the caller.'
AS
SELECT DISTINCT m.agent_id
FROM {vault}.`user__sys` u
JOIN {vault}.`user_territory__v` ut
  ON u.`id` = ut.`user__v` AND ut.`isactive` = true
JOIN {vault}.`territory__v` t
  ON ut.`territory__v` = t.`id`
JOIN {mapping_table} m
  ON m.territory_name = t.`name__v`
WHERE u.`status__v` = 'active__v'
  AND lower(u.`email__sys`) = current_oauth_custom_identity_claim()
"""
run_sql(ddl_token, view_sql)
run_sql(ddl_token, f"GRANT SELECT ON VIEW {directory_view} TO `{runtime_sp}`")
run_sql(ddl_token, f"ALTER VIEW {directory_view} OWNER TO `{view_owner}`")
print(f"Created {catalog}.{schema}.my_genie_agents, owned by {view_owner}, readable by {runtime_sp}")

# COMMAND ----------

# MAGIC %md
# MAGIC ### Let the broker's service principal reach the view
# MAGIC
# MAGIC The service principal also needs `USE CATALOG` and `USE SCHEMA`. These run as you, so you need to own (or be able to
# MAGIC grant on) the catalog and schema. It gets no access to `territory_agents` or the Vault CRM tables.

# COMMAND ----------

spark.sql(f"GRANT USE CATALOG ON CATALOG `{catalog}` TO `{runtime_sp}`")
spark.sql(f"GRANT USE SCHEMA ON SCHEMA {target} TO `{runtime_sp}`")
display(spark.sql(f"SHOW GRANTS ON VIEW {directory_view}"))

# COMMAND ----------

# MAGIC %md
# MAGIC ## 5. Check the view for a test user
# MAGIC
# MAGIC Compares two answers for the test email:
# MAGIC
# MAGIC - **Expected:** the same joins, run as you without the claim.
# MAGIC - **Through the view:** what the broker will see, using a token that carries the test email as its claim. This uses the
# MAGIC   administration service principal's token; the broker gets the same rows because the view filters only on the claim.
# MAGIC
# MAGIC The two lists should match. An email with no mapped territory returns no rows, not an error.

# COMMAND ----------

test_email = dbutils.widgets.get("test_email").strip().lower()
if not test_email:
    raise ValueError("Set test_email to a user's email")

expected = spark.sql(
    f"""
    SELECT DISTINCT m.agent_id, t.`name__v` AS territory_name
    FROM {vault}.`user__sys` u
    JOIN {vault}.`user_territory__v` ut ON u.`id` = ut.`user__v` AND ut.`isactive` = true
    JOIN {vault}.`territory__v` t ON ut.`territory__v` = t.`id`
    JOIN {mapping_table} m ON m.territory_name = t.`name__v`
    WHERE u.`status__v` = 'active__v' AND lower(u.`email__sys`) = :email
    ORDER BY m.agent_id
    """,
    args={"email": test_email},
)
display(expected)

claimed_token = claim_token(
    dbutils.secrets.get(scope, dbutils.widgets.get("ddl_client_id_key")),
    dbutils.secrets.get(scope, dbutils.widgets.get("ddl_client_secret_key")),
    test_email,
)
through_view = sorted(row[0] for row in run_sql(claimed_token, f"SELECT agent_id FROM {directory_view}"))
expected_ids = sorted({row.agent_id for row in expected.collect()})
print(f"Through the view for {test_email}: {through_view}")
print("Match" if through_view == expected_ids else f"MISMATCH: expected {expected_ids}")
