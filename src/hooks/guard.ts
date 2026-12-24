// Agents of the old relay run this path; the guard itself moved.
import { main } from '../backends/claude/guard.ts';

export { decide } from '../backends/claude/guard.ts';

if (import.meta.main) await main();
