import test from 'node:test';
import assert from 'node:assert/strict';

import { diningAreaModel } from '../businessos/platform/layout/diningAreaModel.js';
import { tableMasterModel } from '../businessos/platform/layout/tableMasterModel.js';
import { tableProjectionService } from '../businessos/platform/table_state/tableProjectionService.js';

const originalWindow = globalThis.window;

function installMasterData(areas, tables) {
  globalThis.window = {
    __APP__: {
      platform: {
        dataGateway: {
          getCachedCollection(name) {
            if (name === 'dining_areas') return areas;
            if (name === 'tables_master') return tables;
            return [];
          }
        }
      }
    }
  };
}

test.after(() => {
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
});

test('operational dining areas exclude archived areas and do not redirect archived lookups', () => {
  installMasterData([
    { id: 'area-active', name: 'Main Hall', status: 'OPEN' },
    { id: 'area-archived', name: 'Old Bar', status: 'ARCHIVED' }
  ], []);

  assert.deepEqual(diningAreaModel.getAllAreas().map(area => area.id), ['area-active']);
  assert.equal(diningAreaModel.getArea('area-archived'), null);
});

test('operational tables exclude archived tables and tables in archived areas', () => {
  installMasterData([
    { id: 'area-active', name: 'Main Hall', status: 'OPEN' },
    { id: 'area-archived', name: 'Old Bar', status: 'ARCHIVED' }
  ], [
    { id: 'table-active', tableNumber: 1, tableCode: 'T-01', areaId: 'area-active', status: 'ACTIVE' },
    { id: 'table-archived', tableNumber: 2, tableCode: 'T-02', areaId: 'area-active', status: 'ARCHIVED' },
    { id: 'table-under-archived-area', tableNumber: 3, tableCode: 'T-03', areaId: 'area-archived', status: 'ACTIVE' }
  ]);

  assert.deepEqual(tableMasterModel.getAllMasterTables().map(table => table.id), ['table-active']);
  assert.deepEqual(tableMasterModel.getTablesByArea('area-archived'), []);
  assert.equal(tableMasterModel.getTableMaster('table-archived'), null);
});

test('table projections reject archived tables and tables whose parent area is archived', () => {
  installMasterData([
    { id: 'area-active', name: 'Main Hall', status: 'OPEN' },
    { id: 'area-archived', name: 'Old Bar', status: 'ARCHIVED' }
  ], []);

  assert.equal(tableProjectionService.getTableProjection({
    id: 'table-archived',
    tableNumber: 9,
    areaId: 'area-active',
    status: 'ARCHIVED'
  }), null);

  assert.equal(tableProjectionService.getTableProjection({
    id: 'table-under-archived-area',
    tableNumber: 10,
    areaId: 'area-archived',
    status: 'ACTIVE'
  }), null);
});
