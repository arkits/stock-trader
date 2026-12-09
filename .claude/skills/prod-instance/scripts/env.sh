# Shared settings for the prod-instance scripts. Source it; do not run it.
# Override any of these in the environment.
: "${ST_URL:=http://100.82.97.113:4108}"   # dashboard/API on agnee's Tailscale address
: "${ST_SSH:=arkits@agnee}"                # Dokku host
: "${ST_APP:=stock-trader}"                # Dokku app name
# DASHBOARD_PASSWORD: set it if the deployed app has one (it currently does not).
ST_CURL_AUTH=()
if [ -n "${DASHBOARD_PASSWORD:-}" ]; then ST_CURL_AUTH=(-u "agent:${DASHBOARD_PASSWORD}"); fi
