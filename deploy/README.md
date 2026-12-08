# Auto-deploy to agnee

A push to `main` deploys itself:

1. GitHub Actions runs `.github/workflows/ci.yml` (tests, lint, build) on the commit.
2. On agnee, cron runs `autodeploy.sh` every 2 minutes. When `main` on GitHub is ahead of
   the running `GIT_REV` and CI passed on that commit, it runs
   `dokku git:sync --build stock-trader https://github.com/arkits/stock-trader.git <sha>`.

A commit whose CI fails is skipped until `main` moves on. A running build that is newer
than `main` (pushed by hand with `git push dokku main:main`) is never rolled back.
The old container gets the app's 330 s stop timeout, so a run in progress finishes first.

## Install on agnee

```sh
scp deploy/autodeploy.sh arkits@agnee:~/bin/stock-trader-autodeploy
ssh arkits@agnee 'chmod +x ~/bin/stock-trader-autodeploy'
ssh arkits@agnee '(crontab -l 2>/dev/null; echo "*/2 * * * * \$HOME/bin/stock-trader-autodeploy 2>&1 | logger -t stock-trader-autodeploy") | crontab -'
```

Logs: `ssh arkits@agnee 'journalctl -t stock-trader-autodeploy -n 50'`.
Pause: comment out the line with `crontab -e`.
