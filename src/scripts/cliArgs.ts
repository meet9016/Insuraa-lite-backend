/**
 * Command-line options for the npm scripts (`npm run <script> -- --name=value --flag`).
 *
 * Windows PowerShell drops the `--` separator before npm sees it, so npm takes the options as its
 * own settings and passes them to the script as environment variables (npm_config_<name>, dashes as
 * underscores: `--tenant=x` -> 'x', `--dry-run` -> 'true', `--no-x` -> npm_config_x='') instead of
 * arguments. Both places are read, so the same command works in PowerShell, cmd and bash.
 * npm drops a few option names entirely (e.g. `--apply`); in PowerShell write the separator quoted,
 * `npm run <script> '--' --apply`, which passes every option as a normal argument.
 */
const envName = (name: string) => `npm_config_${name.replace(/-/g, '_')}`;

/** `--name=value` -> 'value'; undefined when not given. */
export const arg = (name: string): string | undefined => {
  const fromArgv = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (fromArgv) return fromArgv.slice(name.length + 3);
  const fromNpm = process.env[envName(name)];
  return fromNpm && fromNpm !== 'true' ? fromNpm : undefined;
};

/** `--name` given? (`--no-x` is also recognised in the form npm turns it into: npm_config_x='' or 'false'). */
export const flag = (name: string): boolean => {
  if (process.argv.includes(`--${name}`)) return true;
  if (process.env[envName(name)] === 'true') return true;
  if (!name.startsWith('no-')) return false;
  const negated = process.env[envName(name.slice(3))];
  return negated === '' || negated === 'false';
};
