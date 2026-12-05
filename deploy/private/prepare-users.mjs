import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  writeFile,
  rename,
  rm,
  realpath,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';

const accounts = [
  ['owner', 'GEV_PRIVATE_PASSWORD'],
  ...Array.from({ length: 5 }, (_, i) => [
    `viewer${i + 1}`,
    `GEV_VIEWER${i + 1}_PASSWORD`,
  ]),
];

async function main() {
  const args = process.argv.slice(2);
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (
      !['--caddy', '--output'].includes(args[i]) ||
      !args[i + 1] ||
      options.has(args[i])
    )
      throw new Error('Usage: prepare-users.mjs --caddy PATH --output PATH');
    options.set(args[i], args[i + 1]);
  }
  if (!options.has('--output'))
    throw new Error('An explicit private credential output path is required');
  const passwords = accounts.map(([, key]) => process.env[key]);
  if (
    passwords.some(
      (password) =>
        typeof password !== 'string' ||
        password.length < 20 ||
        /[\x00-\x1f\x7f]/.test(password),
    )
  )
    throw new Error(
      'All six passwords must contain at least 20 characters and no control characters',
    );
  if (new Set(passwords).size !== accounts.length)
    throw new Error('All six passwords must be different');

  const root = await realpath(
    fileURLToPath(new URL('../../', import.meta.url)),
  );
  const requirePrivatePath = (file) => {
    const path = relative(root, file);
    const inside =
      path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
    if (inside && path !== '.env.private-auth')
      throw new Error(
        'Inside the checkout, use only the ignored root .env.private-auth file',
      );
  };
  const requestedOutput = resolve(options.get('--output'));
  requirePrivatePath(requestedOutput);
  await mkdir(dirname(requestedOutput), { recursive: true, mode: 0o700 });
  const output = join(
    await realpath(dirname(requestedOutput)),
    basename(requestedOutput),
  );
  requirePrivatePath(output);

  const lines = [];
  for (let i = 0; i < accounts.length; i++) {
    const hash = spawnSync(
      options.get('--caddy') || 'caddy',
      [
        'hash-password',
        '--algorithm',
        'argon2id',
        '--argon2id-memory',
        '65536',
        '--argon2id-time',
        '3',
      ],
      {
        input: `${passwords[i]}\n`,
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
        timeout: 15000,
      },
    );
    if (hash.status !== 0 || !/^\$argon2id\$[^\r\n]+$/.test(hash.stdout.trim()))
      throw new Error('Caddy did not produce an Argon2id credential');
    lines.push(`${accounts[i][0]} ${hash.stdout.trim()}`);
  }
  const temporary = await mkdtemp(join(dirname(output), '.env.private-users-'));
  try {
    const file = join(temporary, 'users.caddy');
    await writeFile(file, lines.join('\n') + '\n', { mode: 0o600 });
    await rename(file, output);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  console.log(
    'Prepared owner and five viewer credentials without displaying them.',
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
