import puppeteer from "@cloudflare/puppeteer";

const WFAA_URL = "https://www.fieldarchery.wales/import-121-1";
const CACHE_DURATION_MS = 5 * 60 * 1000;

let cachedResult = null;
let refreshPromise = null;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse({ status: "ok" });
    }
    if (url.pathname !== "/api/records") {
      return jsonResponse({ error: "Not found." }, 404);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed." }, 405, {
        Allow: "GET, OPTIONS"
      });
    }

    try {
      const result = await getRecords(env);
      return jsonResponse(result);
    } catch (error) {
      console.error("Failed to fetch WFAA records:", error);
      return jsonResponse({
        error: "Failed to fetch the complete WFAA records list.",
        details: error instanceof Error ? error.message : String(error)
      }, 502);
    }
  }
};

async function getRecords(env) {
  if (cachedResult && cachedResult.expiresAt > Date.now()) {
    return cachedResult.data;
  }

  if (!refreshPromise) {
    refreshPromise = scrapeRecords(env)
      .then(data => {
        cachedResult = {
          data,
          expiresAt: Date.now() + CACHE_DURATION_MS
        };
        return data;
      })
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
}

async function scrapeRecords(env) {
  const browser = await puppeteer.launch(env.BROWSER);
  try {
    const page = await browser.newPage();
    const response = await page.goto(WFAA_URL, {
      waitUntil: "domcontentloaded",
      timeout: 45000
    });
    if (!response || !response.ok()) {
      throw new Error(`WFAA page returned ${response ? response.status() : "no response"}.`);
    }

    const initialRowCount = Number(await page.evaluate(() => {
      const stateScript = document.querySelector("#wix-warmup-data");
      if (!stateScript) {
        return "NaN";
      }
      const state = JSON.parse(stateScript.textContent);
      const initialRows = state.appsWarmupData.dataBinding.dataStore.recordsByCollectionId.Import481;
      return String(Object.keys(initialRows).length);
    }));
    if (!Number.isInteger(initialRowCount) || initialRowCount < 1) {
      throw new Error("Could not identify the initial WFAA records dataset.");
    }

    await page.waitForFunction(
      count => document.querySelectorAll("table tbody tr").length > count,
      { timeout: 30000 },
      initialRowCount
    );

    let previousRowCount = 0;
    let stableChecks = 0;
    for (let attempt = 0; attempt < 15 && stableChecks < 2; attempt++) {
      const rowCount = Number(await page.evaluate(
        () => String(document.querySelectorAll("table tbody tr").length)
      ));
      if (rowCount > initialRowCount && rowCount === previousRowCount) {
        stableChecks++;
      } else {
        stableChecks = 0;
      }
      previousRowCount = rowCount;
      if (stableChecks < 2) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    if (stableChecks < 2) {
      throw new Error("The WFAA records table did not finish loading.");
    }

    const columns = JSON.parse(await page.evaluate(() => JSON.stringify(
      Array.from(document.querySelectorAll("table thead tr:first-child th"))
        .map(cell => cell.innerText.trim())
        .filter(Boolean)
    )));
    const rows = JSON.parse(await page.evaluate(() => JSON.stringify(
      Array.from(document.querySelectorAll("table tbody tr"))
        .map(row => Array.from(row.querySelectorAll("td"), cell => cell.innerText.trim()))
        .filter(row => row.length > 0)
    )));

    if (columns.length === 0 || rows.length <= initialRowCount) {
      throw new Error("Only the partial server-rendered WFAA records list was available.");
    }
    if (!columns.some(column => column.toLowerCase() === "shoot style")) {
      throw new Error("The WFAA table no longer has the expected Shoot Style column.");
    }

    const records = rows.map(row => Object.fromEntries(
      columns.map((column, index) => [column, row[index] || ""])
    ));
    return {
      source: WFAA_URL,
      fetchedAt: new Date().toISOString(),
      columns,
      records
    };
  } finally {
    await browser.close();
  }
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff"
  };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(),
      "Cache-Control": status >= 200 && status < 300 ? "public, max-age=300" : "no-store",
      ...extraHeaders
    }
  });
}
