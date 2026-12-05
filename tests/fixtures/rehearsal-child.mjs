const mode = process.argv[2];
if (mode === 'startup-crash') process.exit(23);
if (mode === 'ignore-term') process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
process.on('message', ({ id, op, key }) => {
  if (op === 'stop') {
    if (mode !== 'exit-stall' && mode !== 'ignore-term') process.exit(0);
  } else if (op === 'crash') process.exit(24);
  else if (op === 'stall') { /* Deliberately never reply. */ }
  else setTimeout(() => process.send({ id, value: key }), Number(key));
});
if (mode !== 'startup-stall') process.send({ ready: true });
