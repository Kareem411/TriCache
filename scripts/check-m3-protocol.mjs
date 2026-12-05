import { readFile } from 'node:fs/promises';
import { checkM3Protocol } from '../bench/compare/m3-protocol.mjs';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log('node scripts/check-m3-protocol.mjs --protocol <json> [--agreement <json>] [--review]\nReview validates a proposal; the default gate also requires agreement on its exact SHA-256. No scenarios or Docker commands run.');
} else {
  try {
    const options = {};
    for (let index = 0; index < args.length; index++) {
      const flag = args[index];
      if (!['--protocol', '--agreement', '--review'].includes(flag) || Object.hasOwn(options, flag)) throw new Error('Unsupported or repeated option; use --help');
      if (flag === '--review') options[flag] = true;
      else {
        const value = args[++index];
        if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
        options[flag] = value;
      }
    }
    if (!options['--protocol']) throw new Error('--protocol is required');
    const protocol = await readFile(options['--protocol']);
    const agreement = options['--agreement'] ? JSON.parse(await readFile(options['--agreement'], 'utf8')) : undefined;
    const report = checkM3Protocol(protocol, agreement);
    console.log(JSON.stringify({ ...report, mode: options['--review'] ? 'review' : 'gate' }, null, 2));
    if (!report.protocolValid || (!options['--review'] && !report.readyForRehearsal)) process.exitCode = 2;
  } catch (error) {
    console.log(JSON.stringify({ stage: 'protocol-preflight', readyForRehearsal: false, scenarioMatrixRun: false,
      deploymentQualified: false, milestoneAccepted: false, error: String(error) }, null, 2));
    process.exitCode = 2;
  }
}
