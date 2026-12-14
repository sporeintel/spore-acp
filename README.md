# spore-acp

ACP (Agent Client Protocol) adapter for Spore powered by Pi.

## Usage

Sign in interactively before starting an ACP session, or let your ACP client trigger terminal login automatically.

```bash
npx spore-acp --login
```

You can also pass `SPORE_API_KEY` (`sk_spore_...` or `sk_local_...`) in the environment.

## Local ACP Command

Point T3 Code, Zed, or any ACP client at the built binary:

```bash
node /path/to/spore-acp/dist/index.js
```

## License

MIT
