# /outreach - Daily LinkedIn Outreach (API Bridge)

Run the daily LinkedIn outreach via the cloud dashboard API.
The bot runs on Cloud Run with headless Chromium — this CLI streams its progress.

## Workflow

1. **Check status and cookies**: Run `python outreach/run_bot.py --dry-run`
2. **If cookies not configured**: Tell user to go to the dashboard Settings > Cookie Management at `https://linkedin-dashboard-1064689407749.me-west1.run.app/settings`
3. **If limits reached**: Report the numbers and end
4. **If ready**: Run the bot in background: `python outreach/run_bot.py` (from project root)
5. **Monitor progress**: Output streams to the terminal and logs to `bot.log`
   - To check progress later: `tail -20 bot.log`
   - To check final counts: `python outreach/run_bot.py --dry-run`
6. **To stop early**: `python outreach/run_bot.py --stop` or Ctrl+C in the running terminal

## What Happens

- CLI calls `POST /api/start` on the cloud dashboard
- Dashboard spawns LinkedInBot in a background thread (headless Chromium + cookies)
- CLI subscribes to `GET /api/stream` (SSE) and prints formatted progress
- Bot respects daily/weekly limits, timing delays, and personalized notes
- On completion or Ctrl+C, bot stops gracefully on the server

## Flags

| Flag | Purpose |
|------|---------|
| `--dry-run` | Check status and cookie config without starting the bot |
| `--stop` | Send stop signal to a running bot on the server |
| `--url URL` | Override the dashboard URL (default: Cloud Run) |

## Files

- `outreach/run_bot.py` - API bridge CLI (stdlib only, no Playwright)
- `outreach/runner.py` - Local plan generation and status display (unchanged)
- `outreach/config.json` - Templates, limits, search queries (synced via GCS)
- `outreach/tracker.json` - State tracking (synced via GCS)
- `dashboard/app.py` - Cloud dashboard with API endpoints (unchanged)
- `dashboard/linkedin_bot.py` - The actual bot engine (runs on server)

## Important

- The bot runs on the **cloud server**, not locally — no Chrome or Playwright needed
- If cookies expire, the bot will fail. Refresh them in the dashboard Settings page
- Do NOT try to drive a local browser via MCP while the cloud bot runs
