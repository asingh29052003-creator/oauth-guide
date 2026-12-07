# OAuth Guide

Know how hard, how long and what to prepare before you build an OAuth integration for an AI agent.

## 1. Problem
A developer building an agent that connects to someone's Gmail, Shopify or Threads usually needs their own OAuth app with that provider, and may need provider approval. The answers (how hard, how long, what blocks you) sit in scattered docs and forums, so nobody can tell if it is an hour or weeks. Primary user: the developer. Secondary: Composio, whose users hit this wall.

## 2. What it is
- **Apps**: a directory of 100 apps with icons, searchable by what your agent does. Four have researched guides; the rest are generated on request.
- **Guides**: per app, split by who connects (internal, public, B2B). Each shows tier, difficulty, time and effort (your working time vs provider waiting), requirements, steps marked "agent can do" or "you do", scopes, review pack, rejection reasons, blockers, evidence, and "What we actually tried".
- **Generate**: type an app name or website; an agent researches it and returns a guide. Guides can be shared by link and exported as Markdown or PDF (print).

## 3. Why these four demo apps
They span the range: Gmail (hard, sensitive-scope verification), Shopify (hard, public-app review), Webflow (moderate, documented review), Threads (heavy, Meta's several separate approval processes). Internal use is easy in all four, which is the point of splitting by audience.

## 4. Four labels that are never interchangeable
| Label | Meaning |
|---|---|
| researched live | an agent searched and opened pages; claims link to pages it retrieved |
| unverified draft | written from model memory, no page read (only appears if no research backend is connected and a fallback exists; this server never produces one) |
| human-reviewed | a person checked it against sources (none yet) |
| setup-tested | someone actually attempted the setup (only what "What we actually tried" lists as completed) |

## 5. Architecture
    browser (public/index.html, single file, no build)
       |  GET /api/health            -> {ok, live}
       |  POST /api/generate {app}   -> NDJSON stream: status..., then guide | error
    server.js (Node 20, no dependencies)
       |-- rate limit (per address/hour), concurrency cap, 6h cache, input checks
       |-- research agent: Gemini (google_search + url_context)  or  Anthropic (web_search + web_fetch)
       |-- finalize(): keeps only evidence the backend saw   --> strictCheck(): rejects unsupported guides
    No API key ever reaches the browser. Guides in share links carry the guide itself (gzip + base64url in the URL hash).

## 6. Research method
The agent is told to find the provider's official developer docs, open the key pages, separate official from community-reported facts, look up whether Composio supplies the OAuth app, and write "Unknown" when it cannot find something.

## 7. Evidence rules (enforced in code, same for both providers)
- An evidence URL is kept only if its exact address was opened or appeared in search results. A matching hostname is not enough. Never-retrieved URLs are dropped and noted.
- "Read in full" is true only if the backend saw a successful fetch of that exact page. Search-only sources are marked as such.
- A wait shown as "official" needs an official page that was actually read; otherwise it becomes "Unknown". Community figures stay in their own field.
- Composio managed / bring-your-own is shown only if a retrieved composio page backs it; otherwise "unknown".
- Nothing is ever marked tested. "What we actually tried" is written by the server from what really happened: web research = completed; creating an app = needs a human; submitting and testing = not attempted.
- A guide is rejected if all sources were dropped, if over half the steps or requirements lack a valid source, or if a claimed wait cites nothing. Errors name the field.

## 8. Setup attempts
Agents may read and search. They do not log in, create accounts or apps, accept terms or submit anything. Human attempts (for example a person walking through a provider's developer portal) are recorded in the guide's "What we actually tried" with what happened and where they were blocked.

## 9. Run locally
    node -v        # 20+
    $env:GEMINI_API_KEY = "your-key"     # free key: aistudio.google.com/apikey  (or ANTHROPIC_API_KEY)
    node server.js                        # http://localhost:8080
    npm test                              # no keys or network needed; model calls are mocked

Environment variables: GEMINI_API_KEY or ANTHROPIC_API_KEY (one required for live research), GEMINI_MODEL (default gemini-3.8-flash), MODEL (Anthropic, default claude-sonnet-5-5), MAX_PER_IP_HOUR (6), MAX_CONCURRENT (3), PORT (set by Cloud Run).

## 10. Deploy to Google Cloud Run
Simple:
    gcloud run deploy oauth-guide --source . --region asia-south1 --allow-unauthenticated --timeout 900 --max-instances 3 --set-env-vars GEMINI_API_KEY=your-key
Better (Secret Manager):
    "your-key" | gcloud secrets create gemini-api-key --data-file=-
    gcloud run deploy oauth-guide --source . --region asia-south1 --allow-unauthenticated --timeout 900 --max-instances 3 --set-secrets GEMINI_API_KEY=gemini-api-key:latest
    # if it complains about access, grant the run service account roles/secretmanager.secretAccessor on the secret
Then open the URL in a private window, check /api/health shows {"live":true}, and generate an app that is not in the list. Set a spend limit on the key. Delete the service when review ends.

## 11. Known limitations and what is not verified
- The Gemini and Anthropic adapters were tested only against mocked replies. The real response shapes, the free-tier terms for URL reading, and a real end-to-end research run are NOT VERIFIED until you run it with a key.
- Cloud Run deployment is not verified from here.
- The four guides were researched by an agent from official docs and checked by a schema. A person has not reviewed them line by line. The Threads guide has pages read only in part and is the weakest.
- Time estimates for the four guides are our own counts from the steps, not measured.
- No OAuth app was created or approved for any guide unless "What we actually tried" says so.
- Use-case groupings and the 100-app list are our own; whether Composio supports each app is unchecked unless a guide says so.
- Share links carry the whole guide in the URL, so anyone with the link can read it; they hold no keys or private data.
