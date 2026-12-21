import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every test file gets its own data folder and the mock platform.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'primetime-test-'));
process.env.PRIMETIME_HOME = home;
process.env.PRIMETIME_MOCK = '1';
process.env.PRIMETIME_TZ = 'Asia/Dubai';
process.env.PRIMETIME_LOGIN_LIMIT = '1000';
process.env.PRIMETIME_PORT = String(14100 + Math.floor(Math.random() * 800));
export { home };
