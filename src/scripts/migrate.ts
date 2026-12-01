import { config } from '../config.js';
import { createPool } from '../db.js';
import { migrate } from '../seed/migrate.js';

const url = process.argv.includes('--test') ? config.testDatabaseUrl : config.databaseUrl;
const pool = createPool(url, 2);
await migrate(pool, (m) => console.log(m));
await pool.end();
console.log('✅ Migration xong.');
