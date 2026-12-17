import { writeFileSync } from 'node:fs';
import { generateBaseDdl } from '../src/store/schema.ts';
writeFileSync(new URL('../db/migrations/001_init.sql', import.meta.url), generateBaseDdl());
console.log('wrote db/migrations/001_init.sql');
