'use strict';

/** The worker of tests/fixtures/migration/migrate-worker.cjs, whose migrations take exported data back. */
require('tsx/cjs');
const migrationCase = require('./migration-case.cjs');

const { migrate } = migrationCase;
migrationCase.migrate = data => migrate(data, { isAfterExport: true });
require('../fixtures/migration/migrate-worker.cjs');
