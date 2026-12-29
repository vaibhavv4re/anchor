import test from "node:test";
import assert from "node:assert/strict";
import { formatCashierRasterEscPos, enqueueCashierDocumentPrintJob } from "../src/services/printService.mjs";

function raster(width, height = 2) {
  return { width, height, bitmapBase64: Buffer.alloc((width / 8) * height, 0xAA).toString("base64") };
}
function rasters() {
  return {
    "58": { paperWidthMm: 58, documents: [raster(384)] },
    "80": { paperWidthMm: 80, documents: [raster(576)] }
  };
}

test("cashier raster formatter emits ESC/POS raster commands for 58mm and 80mm", () => {
  for (const width of [384, 576]) {
    const raw = Buffer.from(formatCashierRasterEscPos(raster(width)), "base64");
    assert.equal(raw[0], 0x1b);
    assert.ok(raw.includes(Buffer.from([0x1d,0x76,0x30,0x00])));
  }
});

test("cashier raster formatter rejects malformed dimensions and bitmap lengths", () => {
  assert.throws(() => formatCashierRasterEscPos({ width: 100, height: 1, bitmapBase64: "" }), /INVALID_CASHIER_RASTER_DIMENSIONS/);
  assert.throws(() => formatCashierRasterEscPos({ width: 576, height: 2, bitmapBase64: Buffer.alloc(1).toString("base64") }), /INVALID_CASHIER_RASTER_LENGTH/);
});

test("cashier document queues the raster matching the configured CASHIER printer width", async () => {
  const calls = [];
  const client = { query: async (sql, params) => {
    calls.push({sql,params});
    if (sql.includes("SELECT * FROM anchor_local_printers")) return {rowCount:2,rows:[
      {id:"p58",transport:"WINDOWS_SPOOLER",agent_id:"cashier-pc",paper_width_mm:58,copies:1,target:"Cashier 58"},
      {id:"p80",transport:"RAW_TCP_9100",agent_id:null,paper_width_mm:80,copies:1,target:"Cashier 80"}
    ]};
    if (sql.includes("INSERT INTO anchor_local_print_jobs")) return {rowCount:1,rows:[
      {id:"pjob_test",printer_id:params[2],station:"CASHIER",document_type:"BILL",reference_id:params[3],status:"QUEUED"}
    ]};
    throw new Error("Unexpected SQL");
  }};
  const result = await enqueueCashierDocumentPrintJob(client,{
    tenantId:"tenant-test",requestId:"request-test-003",title:"Invoice",rasters:rasters(),
    onlineAgents:new Set(["cashier-pc"])
  });
  assert.equal(result.fallbackToBrowser,false);
  assert.equal(result.jobs.length,1);
  const payload = JSON.parse(calls[1].params[5]);
  assert.equal(payload.paperWidthMm, 58);
  assert.equal(payload.documentCount, 1);
  const queued = Buffer.from(calls[1].params[6], "base64");
  assert.ok(queued.includes(Buffer.from([0x1d,0x76,0x30,0x00])));
});

test("cashier document falls back only when no configured printer can receive jobs", async () => {
  const client = {query:async()=>({rowCount:1,rows:[
    {id:"p58",transport:"WINDOWS_SPOOLER",agent_id:"offline-pc",paper_width_mm:58}
  ]})};
  const result=await enqueueCashierDocumentPrintJob(client,{
    tenantId:"tenant-test",requestId:"request-test-004",rasters:rasters(),onlineAgents:new Set()
  });
  assert.equal(result.fallbackToBrowser,true);
  assert.equal(result.reason,"CASHIER_PRINT_AGENT_OFFLINE");
});
