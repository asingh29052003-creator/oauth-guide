# Deploy in about 10 minutes (Google Cloud Run)

Needs: a Google Cloud project with billing enabled (Cloud Run has a free tier) and a Gemini API key from https://aistudio.google.com/apikey

1. Unzip this folder and open a terminal inside it.
2. `gcloud run deploy oauth-guide --source . --region asia-south1 --allow-unauthenticated --set-env-vars GEMINI_API_KEY=PASTE_KEY_HERE`
   (Or store the key in Secret Manager; see README section on deploy.)
3. Open the URL it prints. The page checks /api/health and turns live research on by itself.
4. Check: open the URL, type an app that is not in the library, and confirm progress lines appear.

Never commit the key. Limits are built in: 6 generations per visitor per hour, 3 at once.
