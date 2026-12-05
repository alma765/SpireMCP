# Spire (read-only) MCP connector

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server for the
[Spire Systems](https://www.spiresystems.com) business management software (Spire API v2).
It lets Claude look things up in a Spire company database. It only ever sends HTTP `GET`
requests, so it cannot change anything in Spire.

## Tools

| Tool | What it does |
|---|---|
| `spire_list_companies` | Lists the company databases on the Spire server |
| `spire_customers` | Searches customers |
| `spire_vendors` | Searches vendors |
| `spire_inventory_items` | Searches inventory items |
| `spire_sales_orders` | Searches open sales orders |
| `spire_sales_history` | Searches invoiced sales history |
| `spire_purchase_orders` | Searches purchase orders |
| `spire_get_record` | Gets one record by id from any collection |
| `spire_financial_statements` | Builds an income statement and balance sheet from the general ledger for any period |
| `spire_get` | Advanced: `GET` any path under `/api/v2/` |

The list tools accept `q` (text search), `filter` (Spire JSON filter), `sort`, `fields`,
`start` and `limit`.

## Install in the Claude desktop app

1. Build the bundle (see below) or download a released `.mcpb` file.
2. Open the `.mcpb` file with the Claude desktop app, or drag it onto **Settings → Extensions**.
3. Fill in:
   - **Spire server URL**, e.g. `https://192.168.1.20:10880`
   - **Username / password** of a Spire user with API access (a dedicated read-only user is best)
   - **Default company** (optional)
   - **Allow self-signed certificate** (leave on unless your Spire server has a trusted certificate)

The computer running Claude must be able to reach the Spire server (same office network or VPN).

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `SPIRE_URL` | `https://localhost:10880` | Spire server base URL |
| `SPIRE_USERNAME` | | Spire username |
| `SPIRE_PASSWORD` | | Spire password |
| `SPIRE_COMPANY` | | Default company database |
| `SPIRE_ALLOW_SELF_SIGNED` | `true` | Accept the self-signed certificate Spire servers usually use |

## Build

```bash
npm install
npx @anthropic-ai/mcpb pack . spire-readonly.mcpb
```

Run directly (stdio): `node server/index.js`

## Notes

- Financial statements are built from posted GL balances (`gl/accounts`, `gl/periods`, `gl/groups`).
  They are unaudited and exclude entries dated after the reporting period.
- Responses longer than 60,000 characters are truncated; narrow with `fields`, `q`, `filter` or `limit`.
- Credentials are never stored in this repository; the desktop app stores them in its own settings.
