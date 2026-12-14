# Changelog

User-visible changes in each version. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/). When a version is released, its section is used as the GitHub Release notes. Entries for 0.3.1 and earlier are in Chinese.

## [Unreleased]

### Added

- RRSS now checks GitHub for new versions and shows a notice and a dot on About when one is available. Automatic checks wait 24 hours after success and retry after an hour on failure. You can open the release page or skip that version. About shows the current version with a Check for updates button, and automatic checks can be turned off in Settings → Advanced → Updates. It only notifies; nothing is downloaded or installed.

### Changed

- Switching chats while history is loading now releases inactive conversations sooner. The reader releases audio and video resources when you leave an article and uses less temporary memory when correcting a file's media type.
- Scrolling through Focus skips re-rendering unchanged article cards, reducing work as you browse.
- Closing the reader releases the previous article's page elements sooner, reducing memory retained after reading long articles.
- Focus uses less memory during full refreshes and ranks new articles faster in large libraries, especially when several feeds update in a row. It also skips redundant writes and opens faster during refreshes in libraries with many unscored articles.
- RRSS frees cold SQLite page caches after it has been in the system tray for a minute and keeps the two most recently used idle connections warm.
- Article images now load lazily as you scroll instead of pre-decoding off-screen images in the background, reducing renderer and GPU memory usage when reading image-heavy articles and browsing across multiple articles.
- Smaller application: the Windows executable is about 22% smaller and its download about 18% smaller.

### Fixed

- Turning "Why this" on or off in Focus's View menu now only shows or hides the reasons on the cards; it no longer reloads the list, reorders articles or jumps back to the top.

## [0.5.3] - 2026-12-10

### Added

- A new library opens on a focus page that is the place to add subscriptions: paste a website, blog, article or feed address, and RRSS finds the feeds you can subscribe to, showing each one's type, last update, item count and sample titles. Pick one or several, optionally put them in a folder, or import an OPML file. When nothing is found, the page explains why (the page can't be opened, the site blocks automated visits, no feed was found, or the site needs an RSSHub route) and what to do next.
- "Add subscription…" in the feeds sidebar and the address box in Settings → Subscriptions open the same finder in a dialog.
- After subscribing, a banner shows the first fetch's progress while articles fill in, and a short getting-started checklist suggests turning on rule presets and connecting a model. Both steps are optional; the checklist can be hidden and reopened from About.

### Changed

- The About dialog has an "Open-source licenses" view listing the licenses of RRSS and the third-party software it includes; release builds carry them inside the executable, so the packages gain no extra files.
- Importing an OPML file starts fetching the new feeds right away instead of waiting for the next scheduled refresh.
- Hiding RRSS to the system tray now stops audio and video playback (preserving playback position) and closes any open original-page view. When restoring from the tray within an hour, Focus keeps your reading position and shows a top "N new articles" banner if new items arrived; restoring after an hour or longer switches directly to the latest first page.
- The first launch after upgrading updates the library database. Version 0.5.2 and earlier cannot open the upgraded database.

### Fixed

- In the English interface, the focus toolbar no longer wraps onto a second row at the default window size: the Search, Refresh and Mark all as read buttons collapse to icons whenever their labels don't fit, in any language, instead of only below a fixed window width. The rule composer, vector dimension picker and Pi path field no longer cut off their English text, and the rule composer's submit button now reads "Add rule".
- On Linux systems without a Chinese font (such as minimal installs), the interface no longer shows empty boxes in place of Chinese text: RRSS now bundles a sans-serif font for common Simplified Chinese characters, used only when none of the usual Chinese interface fonts (Microsoft YaHei, Noto Sans CJK, Source Han Sans) is installed.
- Image captions (`<figcaption>`) are now attached to their images instead of running into the following paragraph or appearing as body text, and `<img alt>` is kept for accessibility and load-failure fallbacks instead of being displayed as a visible caption. Image captions also preserve inline links/formatting, support bilingual display alongside the single image, and are re-rendered automatically for existing feed articles when opened.
- Reading an article no longer nudges the page slightly downward when a background feed refresh finishes, related reading loads, or you switch back to the window while the top paragraph is mostly scrolled out of view.
- Automatic list title translation no longer leaves titles in the original language when one part of a batch fails. Titles the service did translate are kept, missing or malformed ones are retried in smaller groups, and titles that still fail are retried a few more times after a short wait. After a pause (daily budget spent or the service refusing requests) the titles on screen are requested again without scrolling away and back.
- Hiding to the system tray or minimizing now keeps the app genuinely idle in the background: on Windows, WebView2 enters low-memory hidden mode (Efficiency Mode), idle periodic checks stop waking the interface, and hidden windows no longer record false article exposures, run background title translations, or tick minute clocks. Reading sessions finish and flush cleanly when hiding to the tray or quitting, resume on the next real interaction without creating false short-bounce signals, and the window close button no longer stays stuck in its red hover highlight after restoring from the tray.
- Launching RRSS or finishing a feed refresh on a library with embeddings no longer causes a sustained single-core CPU spike: story clustering now looks up article embeddings via a dedicated index and narrows candidate pairs before comparing vectors, skips redundant refreshes when clustering or interest scoring makes no changes, and avoids running startup image preloading twice.
- Minimizing and restoring the borderless window on Windows (via the titlebar button or the taskbar icon) no longer flashes a blank frame, and the window and WebView background stay matched to the active light or dark theme.

### Security

- Updated the HTML sanitizer, TLS, URL parsing and async runtime libraries to versions with published security fixes, including a cross-site scripting bypass in article HTML cleaning that relied on nested SVG / MathML.
- Installing the managed Pi runtime from a zip archive keeps every file inside the install folder: entries that climb out with `..` or carry a drive prefix are skipped, and a leading `/` no longer points at the filesystem root.

## [0.5.2] - 2026-12-02

### Added

- Model connections have a "Concurrent requests" setting under Advanced (1–16, default 1). Raising it for a local model server lets article translation send several parts at once; cloud services and background tasks keep their current pace.

### Changed

- Clicking the source name above an article title now shows that source in the reader's article drawer instead of a separate panel with the latest three articles. The drawer lists all of the source's articles, loading more as you scroll, with its own All / Unread / Starred filter, and L switches back to the list you came from. In an article opened from the source, J / K, "Dislike and open the next article" and the position follow the source, and going back returns to the article you started from in one step.
- Automatic translation now uses feed language hints and article text to identify languages more accurately and keep lists and the reader consistent, including short English titles, product names in Chinese feeds, and Japanese titles written only in kanji.
- Model translation sends shorter parts by default (about 1,200 characters per request instead of 2,800), and the size can be changed in Settings → Translation when the model service is selected without discarding existing translations.
- Model translation recovers more gracefully on long text and slower local models: parts that time out, exceed the model's context window, or come back malformed are split and retried instead of failing the whole article, and later parts for that model use the smaller size. Very long paragraphs are translated a few sentences at a time and joined back with links and formatting intact, and an individual paragraph missing or garbled in a batch is retried on its own once.
- Article summaries select source text more cleanly: length budgets account for differences between CJK and English text, short code snippets and key table rows are kept within bounds, stray headings and unnecessary multi-part splits are avoided, and automatic background summaries skip articles that are already read, disliked, from hidden noisy feeds, or link-only.
- Daily digests, weekly digests and related coverage overviews pick cleaner input: digests filter out disliked and noisy sources, interleave feeds, include lead excerpts for unsummarized articles, make better use of leftover excerpt space with publication times, and avoid unnecessary write conflicts; busy weekly digests and large related-coverage groups stay bounded without repeating the same story. Model connections also remember when a service does not support structured output or custom temperature, avoiding repeated failed requests.
- A feed that returns HTTP 503 without a Retry-After header now fails on its own instead of pausing every feed on the same server. Previously one broken RSSHub route could hold back all other routes on that instance for one to four hours; 429 responses, and 503 responses that say when to retry, still pause the server.
- The first launch after upgrading updates the library database. Version 0.5.1 and earlier cannot open the upgraded database.

### Fixed

- Curly apostrophes, quotes and ellipses in English text no longer render full-width in the Chinese interface, so words like “can’t” stay tight. Quotes next to Chinese characters keep their full width, including inside mixed-language paragraphs.
- Option switches in settings rows such as "AI output language" and the hidden-article "Spot check" no longer stretch across half the row; they take only the width of their options.

## [0.5.1] - 2026-11-24

### Added

- Optional automatic translation in Settings → Translation, off by default. Titles of foreign articles in Focus and feed lists can show a translation, marked with a small language code such as EN so you know the article itself is still in the original language. Opening a foreign article can start translating it right away, within a length limit and the daily generation budget, shown bilingual or as translation only. Individual feeds can be set to always or never translate.

### Changed

- Memory suggestions from chats are more selective. Routine questions no longer produce suggestions; lasting preferences and reusable rules are written in the language you used and must be backed by your own words. When a suggestion updates an existing memory, both are shown side by side, and confirming replaces the original in place and keeps its pinned state. Pending suggestions sit in their own group at the top of memory settings, and reusable rules no longer offer "Add as interest".
- Summaries, digests, related coverage overviews, chat titles, thread compression and the reading assistant follow tighter instructions: less repetition between one-liners, key points and facts, more focused single-fact digest lines, fewer unprompted remarks about what was left out in chat, consistent source naming in related coverage overviews, and stronger guards against instructions hidden in feed content. Related coverage overviews now pass strict response-format checks.
- Error messages, settings hints and recommendation explanations read more clearly in Simplified Chinese and English: internal error prefixes and raw technical codes are gone, built-in rule presets are translated, outdated menu names are updated (for example Settings → AI is now Settings → Models), and terms are consistent across Focus, Reader, Feeds and Settings.
- The first launch after upgrading updates the library database. Version 0.5.0 and earlier cannot open the upgraded database.

### Fixed

- Articles you dislike no longer come back in Focus after a refresh, a scope change or a restart, including as the card that replaces a dismissed one. They still appear under Starred and Show all, and undoing the dislike brings them back.
- The experimental fitted Focus ranking is steadier. Old read articles and reading from the sidebar no longer distort what it learns, an early change in how much you read no longer reverses learned preferences, long titles and numbers carry less weight, and a dislike pushes down more from the same feed and series without affecting other feeds. Newly added feeds and their older back catalog no longer flood the top ten, though they can still appear as occasional picks.
- Quitting during a refresh, a manual summary or while a feed response is being processed no longer risks a freeze. Requests still waiting for database or model access, embedding probes and translations are cancelled, database writes already in progress are given time to finish, and queued ranking work resumes after restart.
- Overlapping or stopped refreshes report consistent results. Interrupted background ranking keeps its pending articles and gives every waiting refresh the same result, ranking already running finishes before the next batch starts, and a late feed deferral no longer completes a newer refresh. Diagnostics keep buffered article data until processing finishes, even when a refresh is stopped.

## [0.5.0] - 2026-11-23

### Added

- Choose how often feeds refresh. Set a default interval in minutes under Settings → Feeds → Fetching, or give a single feed its own interval in its editor, which also shows when the feed last refreshed and when it refreshes next. New intervals apply right away.
- Feeds that fail to refresh or whose site is rate-limiting requests carry a badge in the sidebar, the feed list and the feed's timeline. The timeline explains the problem until it clears and offers Retry for a failed feed.
- Edit a feed's name, URL, folder or article retention from its timeline header or sidebar menu, and unsubscribe there after confirmation.
- Click a subscription name above an article title to browse its three most recent articles in a sidebar, then return to the original article or open the subscription's full timeline.
- The reader plays cached audio and video from WordPress posts, lazy-loaded players and podcast feed attachments, with native controls shown before playback. Videos show a feed-supplied cover or a saved first frame and download only when you press Play. When a codec is unavailable, a link opens the media in the browser; YouTube and Bilibili videos open on their original sites from cover cards.
- An experimental fitted ranking model can be turned on from the Focus View menu. It learns how much each signal matters from your own reading and falls back to the default ranking until it has enough data. With it on, how long a feed's articles stay in Focus depends on how often the feed publishes, from about three days for ten posts a day to about three weeks for a weekly, while feeds posting less than about once a week never age. Feeds you like about equally take turns from day to day, and Focus shows one article per day from a feed you rarely see, marked "Trying" in recommendation details.
- Chat suggests lasting preferences from your own words and uses them across conversations after you confirm them. Conversation summaries stay with their original thread and are deleted with it, and clearing all memories also forgets which suggestions you already saw. Older summaries with no known thread remain available in memory settings.
- Chat titles can be generated on demand from the conversation menu, or automatically after the second successful reply in a new conversation (off by default). Choose a title model in Settings to use either option.

### Changed

- Liking or disliking an article no longer opens rule suggestions. Disliking a Focus card fades it in place with Undo and replaces it with the next article after five seconds; liking, or disliking in the reader, shows a short notice with Undo. Rules are optional behind "Add a rule…"; for dislikes it shows how many recent articles each suggestion would affect and folds away the ones that would also hide articles you read. Liked articles keep a "Liked" mark in Focus, and clicking Like again removes the like.
- Focus ranks today's articles above stories that are days old. Articles lose relevance at the same steady rate in every feed, and stories carried by several feeds get only a small boost, so they no longer push fresher articles down.
- Focus keeps the list varied. Each feed contributes a limited number of articles, quieter feeds and secondary interests get a chance throughout the list and across page breaks, read articles move down and repeatedly seen unread stories cool off. Repeated articles from a busy feed no longer count as a lasting preference for the whole feed, explicit feedback weighs more than a day of casual reading and also helps related topics in other feeds, and grouped reports respect the unread and starred filters. Older unread articles from quieter feeds can still surface, and articles that leave Focus remain in subscriptions and search. Focus loads pages faster in larger libraries.
- While you read in Focus, articles that arrive after the list was loaded appear quietly below your reading position, which also counts the furthest article you reached in the reader. Older articles that rise in the ranking are no longer inserted into the list; they show up further down as you scroll. New articles that would land above your reading position share one button that brings them to the top and keeps the rest of the list as it was.
- Sending a question from the reader opens the conversation immediately with your question and citations visible. The usual chat progress appears as the engine starts, and a failed send keeps the draft ready to retry.
- Search highlights fit the paragraph height. Click the match count to return to the matched line, even with a single result. Close the highlights with × or Escape to keep reading at the same spot, or use the reader's back button to return to the results.
- Reader Back unwinds one step consistently across the toolbar, keyboard and browser history. Returning to chat stays there, and revisiting an article removes duplicate reading steps.
- Feed articles and Markdown preserve superscripts, subscripts, strikethrough, underlines and highlights.
- Default logs are quieter during normal work. Enable Detailed logging in Settings → Diagnostics to see individual command, database and window-close timings. Stalls of two seconds or more (a busy executor, long database work or a full worker queue) and their recovery remain in the default log.
- The first launch after upgrading updates the library database, which can take longer for large libraries. Earlier versions cannot open the upgraded database.

### Fixed

- Minimizing the window no longer makes the page flash, and a maximized window keeps its Restore button while minimized.
- Sending a chat message at the moment the idle chat engine is being shut down no longer fails with a "reply still in progress" error; the message waits for the engine to restart.
- Starting a new chat from a reader citation no longer shows "Another chat is replying" while its first reply arrives.
- Articles that Focus mixes in for variety no longer split a grouped report. With noisy feeds hidden, their articles also stay out of expanded groups, group-wide mark-as-read and similar-report summaries, and automatic summaries only count feeds you can see.
- The lead story's title in Focus no longer cuts off the bottoms of letters such as g, y and p.
- Returning from a citation conversation restores the article's original navigation, so Back reaches the starting page instead of cycling between the article and chat.

## [0.4.1] - 2026-11-18

### Fixed

- Cache eviction and cleanup errors no longer make successfully saved images, audio/video, feed icons, or web snapshots appear to fail.
- Interest changes save successfully in large libraries while embeddings are updating; expensive ranking recalculation runs in the background.
- Full-text fetches report concurrent content changes separately from network failures, and unreadable body caches are rebuilt automatically.
- Reading, search, and feed lists avoid unnecessary icon scans and repeated body parsing. Failed settings queries report errors instead of showing defaults. Chat startup can be stopped during a slow handshake, streamed replies render off the event loop, and client setup no longer holds a shared cache lock while reading configuration or building connections.
- Interest edits handle overlapping small batches of embedding updates, cluster merges avoid loading old article vectors, and failed media registration or rolled-back web snapshots clean up newly written cache files.
- Background refreshes, clustering, interest updates, and vector preparation use shorter database writes so reading actions stay responsive. Cached images no longer write access timestamps while loading, file cleanup runs after commit, and diagnostics capture database waits and delayed close prompts.
- Closing the window responds right away: the "close RRSS" prompt (or hiding to the tray) no longer waits while background updates are busy, and the choice in the prompt takes effect immediately.
- Digest follow-ups: sending a question now scrolls to it and keeps following the reply, instead of jumping to the start of the follow-up section; the input no longer overlaps the digest text behind it when it grows taller, and long model names are shortened so they do not crowd the input.
- Original web pages open again after you change the proxy settings, without having to clear the original-page data first. Pages opened with the old proxy lose their sign-ins for the rest of the session.
- Settings → Diagnostics shows its status in the interface language again (it had switched to English only), with sizes in MB and the statistics split into lines.

## [0.4.0] - 2026-11-16

### Added

- English interface: a Language option at the bottom of the settings navigation (System / 简体中文 / English) switches immediately without a restart. It follows the system language by default: Chinese systems get Chinese, everything else gets English.
- AI output language: summaries, digests, related coverage overviews and memories are written in the interface language by default, or in a language you choose under Settings → Models → "AI output language" (Simplified Chinese or English). Only content generated afterwards changes; existing summaries and digests keep their language until regenerated. The chat assistant replies in the language you write in (or the one you ask for) and falls back to this setting when it cannot tell, for example when you only send a link.
- Run in the background: closing the window can hide RRSS to the system tray, where it keeps updating feeds on schedule. The first close asks and can remember the choice; change it later under Settings → Advanced → "When closing the window". The tray menu opens the window, refreshes now or quits, and coming back from the tray shows the latest items in Today. Starting RRSS again brings up the running window.
- "Related reading" at the end of an article: up to 3 articles with similar titles and summaries after "Next article" (requires an embedding model). Esc or "Previous" returns to the original article, and previous / next still follow the original list.
- Syntax highlighting in code blocks: code in the reader, chats and digests is highlighted by the language the source declares; without a declaration it is only colored when the language is recognized reliably. Copied and cited text is unchanged.
- The chat assistant can look up its own current configuration (instructions, enabled tools and skills, current model) to answer questions like "what can you do right now". Read-only, without keys or service addresses.

### Changed

- AI summaries and digests read more directly: summaries no longer say "the article says" or point out what the source leaves out, and drop scores and community reactions; digest items open with a headline-style bold lead, and commands and settings are shown as code.
- Translation now targets the interface language by default: a Chinese interface still translates into Chinese, an English interface into English. A target language chosen earlier is kept.
- Feeds without a title show their host name in every list (local bridges show the route name or address) instead of "Unnamed source" or the full address.
- Proxy addresses with a username and password are shown as `***@host` in the detected system proxy and the generated chat-engine configuration under Settings → Advanced.
- Settings → Models no longer lists "Citation summary" under Summary: the task was never actually used, and a model chosen for it no longer appears.
- Today: right after opening the app, before you start browsing, newly fetched articles appear at the top of the list directly instead of behind a "N new items" prompt; the prompt is used once you scroll, select an article with the keyboard or open one. A fetch that was running at startup no longer scrolls the list you are reading back to the top when it finishes.

### Fixed

- Confirmation prompts for the chat assistant's actions (such as marking an article read or fetching a web page) show the action's name in the interface language instead of fixed Chinese text.
- Compressing the older part of a long chat into memory no longer fails with model services that enforce structured output.
- Importing a preferences file explains why a rule was skipped (for example, an invalid regular expression), without mixed-language messages.
- When a feed fails on its first fetch, a short failure note is kept, and timeouts read "the feed request timed out".
- Code blocks in the reader show the language declared by the source (including common blog formats such as Jekyll, GitHub and Hugo), and Markdown code block language names are normalized. Applies to articles fetched from now on.
- Network proxy: changing the proxy to another host (different scheme, host or port) no longer reuses the saved proxy credentials, and the settings page says they will be cleared on save, so the password is not sent to a different proxy.
- Network proxy: a system bypass list with entries such as `*.example.com` or `host:8080` no longer makes requests fail; entries that can be converted take effect as equivalents, and unrecognized ones are skipped.
- Network proxy: in "System proxy" mode, local tools the chat assistant calls (searching articles, reading web pages) now use the system proxy settings instead of the chat assistant's (Pi's) own proxy or a direct connection.

## [0.3.1] - 2026-11-12

首个公开版本。

### 主要功能

- **今日焦点**：打开就是按规则与兴趣排好序的卡片流，每条都写明推荐原因；「仅关注 / 隐藏弱化 / 所有文章」一键切换，噪声源自动收起。
- **相近报道成组**：同一事件的多家报道合成一组，可一键生成综述，列出共识、各家补充与说法分歧，并标出来源。
- **焦点栏目**：把文件夹设为栏目，按主题分开看。
- **阅读器**：正文清洗后排版，附 AI 摘要；整篇对照翻译与划词翻译（大模型 / DeepL / DeepLX）；原网页在隔离的内嵌网页视图中打开。
- **深度对话**：把整篇文章或划选的一段带进对话，能检索本机文章、调用你配置的外部工具（MCP），回答里的链接回到原文。
- **简报**：自动生成日报 / 周报，每条结论标出来源，读完可直接追问。
- **搜索**：<kbd>Ctrl</kbd> + <kbd>K</kbd> 检索文章与对话，本机全文索引，不调用模型。
- **订阅与规则**：文件夹树与拖动整理、OPML 导入导出、源健康提示；规则读起来像一句话，系统建议的规则要你确认才生效。
- **长期使用**：备份与恢复、文章保留策略、存储占用一览、运行日志与诊断包；全局或按用途的 HTTP / SOCKS5 代理，Windows 可读取系统代理。

### 修复

- Windows 任务栏与标题栏图标按显示缩放选用对应尺寸，不再发糊。

### 发布包

- Linux x86_64、Windows x64（MSVC）与 Windows x64（MinGW），附 `SHA256SUMS`。
