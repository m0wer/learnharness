# Getting started

Download LearnHarness from [learnharness.ai](https://learnharness.ai) or [GitHub Releases](https://github.com/amosblomqvist/learnharness/releases). For running from source, see [Development](development.md).

## Connect models

Open **Settings → Providers** and configure a connection:

- **Provider API keys:** use your own account and pay that provider's rates.
- **Subscription connections:** ChatGPT, GitHub Copilot, and Grok use their respective sign-in flows and account limits. They do not silently fall back to API-key billing.
- **[Claude Code](claude-code.md):** use a separately installed and authenticated CLI. Its own configuration controls routing and billing; this is not a subscription-only guarantee.
- **[Custom endpoint](custom-providers.md):** connect one OpenAI-compatible server, including a local model server. LearnHarness does not install or download models.

Choose **Strong**, **Cheap**, and **Vision** models in Settings. There are no factory model selections. New sessions start with Strong; background roles use their assigned slots or role overrides. A model selected inside an existing session belongs to that session and does not change background-role choices.

If a model search has no matches, use **Refresh** under the no-match message to explicitly check Pi for new models from supported, configured API-key providers. The same refresh is available under **Settings → Agent → Model catalog**. It does not run automatically.

In the desktop setup dialog, a connected ChatGPT account can still have an unavailable model catalog. If setup reports that error, use **Retry** to reload the catalog once the connection recovers.

For optional web search, add a key in **Settings → Providers → Search**. Under **Settings → Agent → Search engine**, Automatic uses the first configured service in this order: Tavily → Brave → Exa → Firecrawl → hosted Ollama → DeepSeek Search. Select a specific engine to use only that service. Research can still fetch known URLs without a search key.

To use DeepSeek Search, enter a [DeepSeek API key](https://platform.deepseek.com/api_keys) in its Search row, even if you already configured a DeepSeek model. Queries go to DeepSeek, which [charges your account for each successful search with results](https://api-docs.deepseek.com/guides/search/#billing). The app's model usage totals do not include these search fees. Dictation has its own engine selection below.

## Start a session

Choose **Teach** and describe what you want to understand. The agent probes your starting point, presents a plan, and teaches through explanations and checks. Reply naturally to accept or revise the plan.

Use the thinking fields to explain your reasoning, uncertainty, or reaction—not only your selected answer. You can type or dictate. Your confidence is self-reported, not an independent assessment.

Choose **Practice** for problems rather than a lesson. Start from selected graph material or describe material directly. Submit your thinking as you work; the model's committed solution is revealed when the problem concludes. Use **Next problem** when ready to continue.

Sessions are saved locally, including earlier messages when context is compacted. The [keyboard guide](keyboard.md) covers submission, focus, question controls, and cancellation.

To save a readable transcript, right-click a teaching or practice session in the sidebar and choose **Export as Markdown**. The export includes recorded learner answers, thinking (including reading notes and practice working), offered and selected question options (and any written Other answer), self-reported confidence when available, and the correct options, explanations, or reference answers revealed after submission. Session and message times use the server's local time zone (your machine in the desktop app), with a numeric UTC offset and seconds precision. It does not include model reasoning, image attachments, or separate side-question conversations. Option letters and chosen or correct markers stay inline with ordinary text. They appear above labels that begin with a blank line, a pipe (`|`), or a Markdown block such as a code block, a table, or a footnote definition. They also appear above a label if adding the markers inline would turn its text into a table. Older sessions may not have all these fields. Review the transcript for private information before sharing it.

## Continue with Tutor on Android

Phone access is experimental. Pairing authorizes one browser and gives it the same access as the local web app. Use a computer and phone you trust. Tailscale provides end-to-end encryption between devices, and HTTPS terminates on your computer. The bridge and the local web server can read the conversation. Pairing adds no separate encryption layer.

Run one production browser server on your computer and use it from both devices. Follow the [source setup](development.md), then run `npm run build` and `node scripts/build-server.mjs`. The packaged desktop app runs its own private server and uses a separate data directory. Never run two servers against the same directory. To reuse an existing desktop library, quit the desktop app and back up the library first. See the [data directory settings](development.md#configuration) before selecting a library for the web app. Keep the computer awake while using it from the phone.

1. Connect the computer and phone to a private Tailscale network. Enable device approval, restrict access to the computer's HTTPS port to your phone, and check that broader rules do not also grant access. Use [Tailscale Serve](https://tailscale.com/kb/1312/serve) for private HTTPS. Never expose the browser server publicly or use Funnel.
2. From the repository root, run `LH_ALLOWED_HOSTS=laptop.example.ts.net HOSTNAME=127.0.0.1 PORT=3000 LH_DATA_DIR="$PWD/data" LH_AUTH_FILE="$PWD/auth.json" node .next/standalone/server.js` with your actual private DNS name. The example uses the web app's usual library. Keep both data paths outside `.next` because a rebuild replaces that directory. Open `http://127.0.0.1:3000/tutor` on the computer to confirm it works.
3. In a separate private terminal, run `node --import tsx scripts/phone.ts https://laptop.example.ts.net` with your actual hostname. The bridge listens on `127.0.0.1:3939` and connects to the server on port 3000. Set `PORT` for the bridge too if you changed the app server port. Install `qrencode` on the computer if you want a terminal QR code.
4. On a host with a free Tailscale HTTPS endpoint, run `tailscale serve http://127.0.0.1:3939` in another terminal. Check that the private HTTPS address matches the bridge's origin. Forward to the pairing bridge only. Port 3000 has no login.
5. Scan the QR code or privately open the single-use link on the phone within ten minutes. Select **Pair this phone** in Chrome, then **Install app** from the browser menu. The browser has full access to the app, including settings, files available to the agent, and usage of your model accounts. Keep the invite private.

WireGuard encrypts traffic between the phone and computer even when it passes through a [self-hosted DERP relay](https://tailscale.com/kb/1232/derp-servers). The coordination service controls which devices may join. The bridge runs on the computer behind Serve. The paired browser gets a secure cookie for seven days. Stop the bridge to revoke access immediately. Restart it to pair again. Stop Serve when finished. No remote service starts automatically. Internet access to your model provider may still be necessary.

On upgrade, existing teaching and practice sessions keep their format. Only an explicit first Tutor message creates the new session. Older upstream builds skip the fork's Tutor records. If you used the fork's previous custom dictation option, reselect **Custom transcription server** and enter its base URL, model, and optional key before recording. Check that the configured server accepts the standard `/audio/transcriptions` path.

## Dictation

Choose an engine under **Settings → Providers → Dictation**. Existing Deepgram setups continue to work without changing settings; otherwise choose an engine explicitly, even if you already have API keys for other services.

| Engine | Setup and audio processing |
| --- | --- |
| Deepgram | Add a [Deepgram API key](https://console.deepgram.com/) with the **Member role or higher** and choose a language. Audio streams directly from the browser to Deepgram using a [short-lived token](https://developers.deepgram.com/reference/auth/tokens/grant). A `403` while obtaining a token may mean the key's role is insufficient. |
| Parakeet (on-device) | Click **Download** to install the [speech model](parakeet-model.md) (about 670 MB). No API key or bundled model; recognition runs on the machine running LearnHarness and automatically identifies one of 25 European languages. The model can be removed from the same settings. |
| Custom transcription server | Enter the full OpenAI-compatible API base URL (for example `http://localhost:8000/v1`), model name, and optional API key. LearnHarness sends audio to `<base URL>/audio/transcriptions`. Localhost is the machine running LearnHarness, not necessarily your browser's machine. Changing the base URL clears the transcription server key. |
| OpenAI | Add an OpenAI API key or reuse your existing OpenAI model key. Audio is sent to OpenAI. |
| Groq | Add a Groq API key or reuse your existing Groq model key. Choose a Whisper model. Audio is sent to Groq. |

Use the microphone or **Mod+D** to start and stop. Review the text before sending. **Esc cancellation discards the pending transcript**; stop normally to keep it. Deepgram's language selector offers its supported regional choices and **Multilingual** recognition. OpenAI, Groq and custom servers receive a generic language hint (for example English rather than British English); **Automatic** sends no hint, and support depends on the model or server. Switching engines retains your saved language choice. Parakeet selects its language automatically. Engines other than Deepgram transcribe the recording after you stop, with a ten-minute recording limit. The selected engine is checked before capture starts. No recording silently falls back to another engine. If transcription fails during a send, the send stops and the error and existing draft remain; already finalized Deepgram words are kept.

## Use local files in a session

In the desktop app, use the paperclip's **Files** or **Folder** choice, or drag files/folders into the content area, to insert their local paths. Files supports any file type and multiple selections; Folder attaches one directory path, including an empty folder, without expanding or reading its contents. Newly picked or dropped known folders get a trailing directory separator so their Folder icon survives saved messages and reloads; files stay unchanged. Older unmarked paths are not retrospectively classified. The agent can then locate/read supported content on the machine running LearnHarness under the existing file-access guards; attaching a path does not grant permissions. This is **not an upload**: originals stay where they are. Ordinary browsers cannot expose these local paths through the picker or drag-and-drop; you can paste a full path instead.

When the teacher reads an image, open its **READ** trace to see a small preview once the result is saved. Click the preview to open the same full-size viewer used for pasted images. After clicking the READ trace, with its summary focused, use Down and Up to move between the summary and previews, then Enter or Space to open a focused preview. Close the viewer with **Esc** or its X. This works in older chats that already have stored image attachments, even if the original files have moved.

The teacher can also show a local raster image inline or request an annotated visual based on it. It can also annotate a figure on a page of a local PDF, such as a diagram on a lecture slide: the visual maker crops the figure from that page itself, so you don't have to screenshot it. Displayed/annotated pictures are saved as session-owned snapshots, so those saved results no longer depend on the original file. This does not snapshot every file attachment. Offline regression tests cover snapshot/payload behavior, not the quality of model-generated annotations.

File tools are read-only but have broad filesystem access under the server's user; they are not confined to a selected folder. The sensitive-path guard blocks known credential/private locations, not all sensitive content. Review what you make available: file content read by an agent may be sent to its configured model provider. See [file-access boundaries](architecture.md#file-access-and-external-services).

## Extract into the graph

For lessons, attach material to a session instead. Use the graph's **Extract files… → Files** or **Folder** picker for Markdown, plain text, or PDFs. This is a separate import flow, not the session's path attachments. Extract files accepts `.txt`, `.md`, `.markdown`, `.rst`, `.org`, `.adoc`, `.tex` and `.pdf` (any letter case); other extensions are turned away with a short message. Each supported file is uploaded for processing; folders organize imported sources.

In **Chains**, use a folder row's **New subfolder** button to name a child folder. Press Enter to create it or Escape to cancel. Drag sources or folders into the hierarchy to reorganize them. These folders are shared with the session sidebar; they do not move your original files or duplicate graph nodes.

- Files are limited to **25 MiB each**. Imports queue independently, with up to three files in flight.
- Within the accepted extensions, PDFs are recognized by their `%PDF-` header and converted locally, without OCR. Image-only pages are skipped and counted; scanner text can be inaccurate. Check the import's notices.
- Other files are read as UTF-8. A zero byte in the first 8 KiB causes rejection before source registration or model calls. This catches many binary files renamed to `.txt`, but is not complete binary detection; UTF-16 text is not decoded correctly and is often rejected. Save text as UTF-8.
- Imported text then goes through model-based proposition/chain extraction. Local PDF conversion does not make the whole import offline.
- Completed chunks survive later failures. Retry is explicit and reprocesses the file; unchanged content is not automatically skipped. The file queue does not survive a page reload.

The graph stores propositions and reasoning chains with source provenance, **not mastery scores**. A proposition's presence is not proof that you understood or retained it. Automatic session extraction can be disabled independently of graph rendering.

## Data, privacy, and usage

Chats, graph records, settings, and credentials live on your machine. Packaged desktop data normally lives under:

| OS | Learning-data folder |
| --- | --- |
| macOS | `~/Library/Application Support/LearnHarness/data` |
| Windows | `%APPDATA%\LearnHarness\data` |
| Linux | `$XDG_CONFIG_HOME/LearnHarness/data`, or `~/.config/LearnHarness/data` |

API-key files sit beside `data`, not inside it. They are plaintext with restrictive file permissions, not an encrypted vault. Keep complete profiles private; do not share credential files or raw debug captures in bug reports.

**Local storage does not mean local-only processing.** Configured models, subscription/CLI services, web research, and dictation can receive content. A local custom model is a separate setup choice, not an offline guarantee for other enabled services.

Click the context/cost row beneath the composer for Session stats. Dollar figures estimate known API costs; subscription, CLI, and custom-endpoint usage are not treated as free. See [context, caching, and costs](compaction-accounting.md) for the details.

Packaged apps support updates under **Settings → General**. Development builds do not run the updater. Report problems through [GitHub Issues](https://github.com/amosblomqvist/learnharness/issues), with reproduction steps and the app/OS version rather than private learning records or keys.
