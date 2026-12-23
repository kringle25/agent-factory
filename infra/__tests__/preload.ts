/** Before any test (bunfig.toml): `ssh` is the one in bin/, which reaches no host. */
process.env.PATH = `${import.meta.dir}/bin:${process.env.PATH}`;
delete process.env.AF_FAKE_NODE;
// bun sets this only where the shell has not.
process.env.NODE_ENV = "test";
// Nor does it run with what this machine's git is set to: a signature, or hooks.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
