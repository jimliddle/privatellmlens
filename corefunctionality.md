### Core Functionality

---

#### Chat Interface

- **Single-file application** — entire app is one `.html` file with no application backend required. Marked, DOMPurify, Highlight.js, JSZip and the icon set are embedded, so core features need no CDN.
- **Content Security Policy** — scripts only from the file and blob URLs, with no script host listed; remote images in rendered output become links. PDF.js, Transformers.js and ONNX Runtime are downloaded, hash-verified and only then run from blob URLs. In-browser models load from a pinned Hugging Face revision.
- **Mobile support** — works on Android with Ollama or llama.cpp via Termux, and supports browser-hosted/local-network use on other mobile devices.
- Text input with Send button and Enter key to submit prompts. **Settings → Typing** can make Enter add a new line instead (Ctrl/Cmd+Enter still sends). The setting is kept per browser.
- **Unsent drafts** — text typed in the box is kept for each thread, in memory and in the encrypted thread record, and restored when you return to the thread or reload.
- **Streaming responses** — assistant replies stream token-by-token in real time.
- Displays a spinner with elapsed time while waiting for a response.
- **Screen wake lock** while generating or downloading a model, and an optional content-free alert (notification, title, sound) when a reply finishes in the background.
- Shows total response time after each reply completes.
- **Markdown rendering** via marked.js — headings, bold, italic, lists, tables, code blocks all formatted correctly.
- **Syntax-highlighted code blocks** via highlight.js with a one-click copy button per block.
- **Light / Dark / System theme** — switchable from Settings, persists across sessions.
- Configurable conversation history and model context.
- Word/token count display in the input area.
- Connection status indicator with auto-refresh every 30 seconds.

---

#### File Attachments and Document Workspaces

- Supports text, Markdown, log, images, PDF, DOCX, PPTX, source code (Python, JavaScript, TypeScript, Java, C, C++, Go, Rust, Ruby, PHP, shell, SQL, YAML, TOML, XML and more), HTML, CSV and JSON files.
- Files can be attached with the paperclip or dragged onto the conversation.
- Previews attachments before sending with cancel option.
- Ordinary document attachments are extracted locally, chunked with overlap, encrypted and persisted as a reusable per-thread document workspace.
- Multiple documents can remain attached to a thread without being re-read or re-extracted for each question.
- SHA-256 content hashing prevents duplicate document storage within the same thread.
- Branching a conversation copies and re-encrypts the document workspace for the new thread.
- **Automatic document strategy** — sends documents directly when they fit the context; oversized targeted questions use hybrid retrieval; oversized whole-document questions use question-directed map analysis.
- **Exact / targeted strategy** — retrieves the most relevant passages for oversized workspaces.
- **Whole-document analysis** — evaluates document sections against the user's question before final synthesis.
- **Hybrid local retrieval** — combines BM25 lexical ranking with local semantic embeddings from `Xenova/all-MiniLM-L6-v2`.
- Semantic embeddings run in a dedicated WASM worker so retrieval does not require an external embedding service and does not compete with an active WebGPU chat model for GPU memory.
- The embedding model is q8 and requires roughly 25 MB of model/tokenizer/config assets on first semantic use; browser caching reuses them afterward.
- Semantic indexing is lazy — embeddings are created only when an oversized targeted query needs retrieval, not merely when a document is attached.
- Each document section is indexed as several ~900-character passages so the whole section is visible to the embedding model; a section ranks by its best passage.
- Normalised passage embeddings are compactly quantised to signed 8-bit values and stored inside the existing encrypted document payload.
- BM25 and semantic rankings are combined using reciprocal-rank fusion.
- A lightweight MMR-style diversification pass reduces redundant adjacent/near-duplicate passages in the final context.
- If the worker, WebAssembly runtime, embedding model or semantic inference is unavailable, document retrieval automatically falls back to local BM25.
- Retrieved passages preserve page, slide or line provenance and can be opened in an exact source-passage viewer.
- **Images** — converted to Base64 and sent to compatible local vision models.
- **Long Context mode** — explicitly sends full files to Gemini (`gemini-3.8-flash` unless another model is typed in Settings). Requires a Gemini API key and remains separate from the private local document workspace.
- Output is sanitised using DOMPurify.

---

#### Thread Management

- **IndexedDB persistence** — threads and messages survive page reloads and browser restarts.
- Create and delete multiple conversation threads.
- Sidebar listing all threads, most recently active first, highlighting the active one. Activity times for older threads are worked out once from their newest message.
- The app reopens the thread used last.
- Switch between threads, loading the corresponding message history and document workspace.
- Auto-creates a default thread on first run.
- **Auto-title** — derives a concise thread title after the first exchange (can be disabled in Settings).
- **Thread search** — search stored messages across threads.
- **Conversation branching** — create a new thread forked from any message point, copying messages and the encrypted document workspace.
- Per-thread model parameters (temperature, top-p, repeat penalty) are saved in IndexedDB.

---

#### Message Actions

All actions appear at the top-right of messages, with a second action row on long messages.

- **Copy** — copies raw message text to clipboard with a brief confirmation.
- **Edit** (user messages) — puts the prompt back in the input field. Nothing is removed until the edited prompt is sent; then the old question and reply are kept as an earlier version of the new reply. If later turns followed, the whole earlier conversation is also kept in a "(before edit)" copy of the thread.
- **Regenerate** (assistant messages) — re-runs the prompt through the same pipeline as Send, including memories, context summary, search, tools, images and WebGPU models. The previous reply is kept as an earlier version; later turns, if any, are kept in a "(before regenerate)" copy.
- **Reply versions** — arrows above a reply switch between its current and earlier versions (up to 20).
- **Branch** — forks the conversation into a new thread from that message point.
- **Delete** — removes the individual message.

---

#### Model Selection

- Fetches available Ollama models from `/api/tags` and llama.cpp models from `/v1/models`.
- Saves the last selected model in localStorage.
- **Model parameter controls** — temperature, top-p and repeat penalty, saved per thread.
- Explicit model-context profiles for Ollama; llama.cpp GPU context follows the active server profile.
- Custom Ollama endpoint configurable in Settings.
- **Ollama model manager** — lists loaded and installed models, unloads, deletes, and downloads by name with progress and cancel.
- Optional in-browser Qwen3.5 WebGPU models.
- **Perplexity AI** — sends the prompt to Perplexity's Agent API with web search switched on, and shows its sources. Model `perplexity/sonar` unless another is typed in Settings. API key required.
- **OpenAI image generation** — generates images through the OpenAI image API, with `gpt-image-2.6-flare` unless another model is typed in Settings. API key required.
- **Cloud model names** — Perplexity, OpenAI image and Gemini models are set in Settings with a current default. A retired model gives an error that names it and points to the setting.

---

#### Local Tool Framework

- **Schema-driven registry** — browser tools are defined once with a name, description, JSON parameter schema, privacy classification (`local` or `external`), availability rule and executor.
- **Local Tools mode** — explicit per-prompt mode exposes only browser-local tools; it does not expose public web search.
- **Initial local tools** — safe calculator, browser current date/time, encrypted workspace document listing, hybrid document search, exact document reading and simple JSON-path inspection.
- **Document provenance** — document search/read reuses the existing clickable source citations and continues citation numbering from any passages already selected by the normal document pipeline.
- **Native provider schemas** — Ollama receives native function schemas; OpenAI-compatible llama.cpp receives the same function definitions through its chat-completions adapter.
- **Compatibility fallback** — browser WebGPU models and local-server models without usable native tool calling use a constrained JSON action protocol over the same registry.
- **Privacy metadata** — every tool is marked `local` or `external`. Web Research uses the same registry but may additionally expose Tavily `web_search`, which is explicitly external and limited to three searches.
- **Bounded execution** — tool-agent loops have fixed step/result limits, treat tool output as untrusted data, and force a final answer when the step budget is exhausted.

---

#### Agentic Features

- **Auto-title threads** — names the thread after the first exchange.
- **Auto-search (Tavily)** — a conservative local router decides whether fresh public-web information is required before performing a Tavily search.
- **Auto-summarise context** — keeps a running summary of older messages on the thread and extends it in batches, rather than re-summarising on every send.
- **Web Research** — structured multi-step Tavily search/answer loop with up to three distinct searches.
- **Proactive clarification** — asks one focused clarification question when enabled and genuinely needed.
- **Suggested follow-ups** — generates contextual follow-up suggestions.
- **Auto-extract memories** — extracts durable facts during idle time when enabled.
- **Auto fact-check** — can verify factual claims through Tavily when enabled.

---

#### Memory System

- Memories are encrypted at rest in IndexedDB.
- **Use Memories** controls whether relevant facts are injected into future prompts.
- **Learn Memories** controls idle-time local extraction of durable facts from conversations.
- Memory selection is relevance- and budget-aware.
- Exact duplicates are ignored and newer conflicting facts can supersede older ones.
- Instruction-like content and likely secrets are rejected.
- Memory review UI supports manual addition, editing and deletion.

---

#### Voice Input

- Voice-to-text via the Web Speech API where supported.
- Microphone button inserts recognised speech into the text field.

---

#### Settings

- **Appearance** — light / dark / system theme and Automatic / Compact / Desktop layout modes.
- **Processing** — document section size, conversation history and model context.
- **Ollama Endpoint** — override the default `localhost:11434`.
- **API Keys** — Perplexity, OpenAI, Tavily and Gemini keys are stored through the encrypted WebCrypto vault.
- **Agentic Functions** — controls for auto-search, title generation, context summarisation, memory use/learning, follow-ups and fact-checking.
- **WebGPU Models** — optional Qwen3.5 browser models with browser-cached downloads.

---

#### Data Storage

- **Early document reading** — attached files are read, and indexed when they are likely to be searched, while the question is typed; progress shows on the file label; nothing is stored until sent.
- **Reusable prompt layout** — thread instructions, then whole documents, then the summary and conversation; per-question memories, search results and passages go last, so model servers can reuse what they have read. Replies show how much was reused.
- **Long-wait question** — when a model's measured speed says reading the prompt will exceed a set limit, the app asks: send anyway, send fewer passages, or cancel.
- **Chat encryption** — message content and thread details are encrypted with the vault key; earlier plaintext chats are migrated on first run.
- **Passphrase lock** — optional; stores the vault key only wrapped by a passphrase-derived key, with an unlock screen, Lock now and background auto-lock.
- **IndexedDB version 6** contains:
  - `messages` — encrypted conversation messages and response metadata.
  - `threads` — encrypted thread name, system prompt, per-thread model parameters and running summary.
  - `memories` — encrypted memory records and metadata.
  - `vault` — non-extractable WebCrypto master key and encrypted provider secrets.
  - `documents` — encrypted per-thread document workspaces, including extracted text, chunks and cached semantic indexes.
- **Document encryption** — AES-256-GCM with additional authenticated data binding each encrypted document payload to its thread and crypto ID.
- **Semantic index privacy** — MiniLM chunk vectors are cached only inside the encrypted document payload; no plaintext vector store or external embedding API is used.
- **localStorage** — non-sensitive preferences and feature settings.
- **Storage durability** — requests persistent storage after the first saved message, document or key (immediately for an installed app); Settings → Storage shows protection status, space used, stored item counts and the last encrypted backup; failed writes are reported.
- Reset IndexedDB button is available in Settings.
- Clear-all-messages and clear-all-memories controls are available without developer tools.

---

#### Export

- **JSON backup** — exports threads, messages and portable settings; API keys, encrypted memories and document workspaces are intentionally excluded.
- **PDF export** — exports the current conversation to a formatted PDF through the browser print flow. Message content is sanitised exactly as in the chat view.

---

#### Error Handling

- Retry logic for model fetching from Ollama.
- Connection status with automatic polling.
- Graceful errors for API failures, missing keys and file-read errors.
- Foreground model and document-processing work can be cancelled.
- Hybrid document retrieval fails open to BM25 if local semantic embedding cannot be used.
