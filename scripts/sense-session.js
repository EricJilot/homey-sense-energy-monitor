'use strict';

// Sign-in and saved session shared by the command-line scripts.

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SESSION_FILE = path.join(__dirname, '..', 'captures', '.session.json');

function loadSession() {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
  } catch {
    return undefined;
  }
}

// Sense replaces the refresh token on use, so every new session has to be kept.
function keepSession(client) {
  client.emitter.on('sessionChanged', (session) => {
    if (!session) return;
    fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(session), { mode: 0o600 });
  });
}

async function signIn(client) {
  const email = process.env.SENSE_EMAIL || await ask('Sense email: ');
  const password = process.env.SENSE_PASSWORD || await ask('Sense password: ', true);
  const mfaToken = await client.login(email.trim(), password);

  if (mfaToken) {
    const code = await ask('Two-factor code: ');
    await client.completeMfaLogin(mfaToken, code.trim(), new Date());
  }
}

function ask(question, hidden = false) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    rl._writeToOutput = (text) => {
      if (text.startsWith(question)) rl.output.write(question);
    };
  }
  return new Promise((resolve) => rl.question(question, (answer) => {
    rl.close();
    if (hidden) process.stdout.write('\n');
    resolve(answer);
  }));
}

module.exports = { keepSession, loadSession, signIn };
