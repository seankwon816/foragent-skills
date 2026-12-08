// Stands in for the system browser in tests. The test puts this script in front of
// `open` and `xdg-open` on PATH. Each call adds one line to FORAGENT_TEST_BROWSER_LOG,
// then the script follows the sign-in link the way a browser would.
import { appendFileSync } from 'node:fs';

appendFileSync(process.env.FORAGENT_TEST_BROWSER_LOG, 'open\n');
try {
  const response = await fetch(process.argv[process.argv.length - 1]);
  await response.arrayBuffer();
} catch {
  // The tests check the outcome through the CLI and the fake server.
}
