# Agent Package Manager for Orca

English · [日本語](README.ja.md) · [MIT](LICENSE)

See which skill packages are missing or out of date in the bot or project you have open in Orca. Choose what to install, update or skip, then send one request. **The plugin checks automatically. You decide when to make changes.**

![Packages panel with one new package and one update selected for a bot](docs/packages.png)

| Where you work | What your request does |
| --- | --- |
| Bot | Sends one message to the bot’s home chat asking it to install the selected skills and accompanying files in its `skills/` folder. |
| GitHub project | Starts the default agent in a new workspace. It asks for one pull request per package covering both `.agents/skills/` and `.claude/skills/`. You review and merge the changes. |

## Install

Use Orca 1.4.314 or later on macOS, with the Orca CLI, Git, Node.js and [GitHub CLI](https://cli.github.com/). Check that `gh` is signed in to an account that can read the repositories you intend to use.

In **Settings → Plugins**, search for **Agent Package Manager for Orca** by **game-dev-rta-club**. You can also use **Add plugin → From a Git URL…** and paste `https://github.com/game-dev-rta-club/orca-agent-package-manager`. Review the access request and enable the plugin.

If you already use a local build or a copy from another publisher, note your settings and disable that copy before enabling the community version. Orca keeps settings separate for each plugin key. For paired bots, update both Macs so each can recognize the other’s plugin.

### Install with the CLI

```sh
gh auth status
orca plugin install game-dev-rta-club/orca-agent-package-manager
```

Orca will show the publisher, version and requested permissions. Check that the publisher is **game-dev-rta-club**. If you approve, run the exact `--approve` command Orca prints on your Mac. You can [review the worker](src/worker.mjs) before granting access.

## Try a package

1. Open **Packages** in Orca’s right sidebar. A new installation has no sources. Choose **Add repository** and enter a trusted GitHub repository as `owner/repo` or its HTTPS URL. For example, [game-dev-rta-club/agentic-stack](https://github.com/game-dev-rta-club/agentic-stack) contains skills for planning work with an agent.
2. For each source, **Suggest installation for bots** starts on. Turn on **Suggest installation for projects** to check GitHub projects too. Use the bell to return to notifications.
3. Open a bot or a project. Check its name at the top. Select **Install**, **Update** or **Skip** for each package. Review the source and versions under **…**.
4. Select **Ask bot to install** or **Ask agent to install**. For an update-only bot request, select **Ask bot to update**. Only the visible selection is submitted. If you skip every package, **Save skipped items** records your choices without sending a request.

![Individual repository settings for bots and projects](docs/settings.png)

🔴 marks repositories ready to install or update. A repository with no installed skills offers **Install**. Once it has installed content, changes such as newly added skills appear as one **Update** for the repository.

The plugin checks GitHub when you switch workspaces, open a new terminal in the workspace or open **Packages**. It sends the last ETag for each source so an unchanged repository needs no new file listing. The panel also refreshes every five minutes. Orca may not report a switch between existing chat tabs in the same workspace. Use the refresh button to check immediately.

For paired bots, the Mac that runs the bot checks its files about once a minute. If the other Mac sees a new release first, it can compare that release with the latest verified file hashes right away. A temporary connection failure triggers an automatic retry after one second. If the connection stays down, the panel shows **Not checked** and gradually spaces out retries to about once a minute.

**Skip** on a new package turns off further notices for that destination. On an update, it only skips that version. Open **Installation status** to resume notices or undo a skip.

Open **Settings → Packages (repositories)**, then expand **Configured chats** under a package. The robot and folder icons identify bots and projects. Select an icon for details or **−** to clear just that choice. Make new choices in the notifications panel. Removing a source leaves installed files in place.

Opening Settings refreshes the Orca bot list. Deleted bots disappear from **Configured chats**. Their choices and request history stay on your Mac. A new bot with the same name gets its own choices because Orca gives it a different ID.

Paused bots stay visible. While a paired Mac is offline, Settings shows the last known names from that Mac. Expand **Earlier bot choices** to check IDs for bots still on the list without a display name. The plugin verifies recipients with live Orca data before sending a request.

## Copy extra folders with skills

In **Settings**, expand a package and choose **Install folders → Add a folder** to select a top-level directory from the source. By default the plugin manages only skills. Changing this setting updates the files checked and included in the next request. It never sends a request on its own.

For example, choosing `instructions` asks the bot or project agent to copy `instructions/example/AGENTS.md` once at that same path relative to the destination root. The root `AGENTS.md` and automatic loading settings stay untouched. Skills keep their usual destinations.

When you select `hooks/` from `game-dev-rta-club/agentic-stack`, **Copy and register in Codex** appears if the folder contains both the setup script and the session hook. The request asks the installer, including Claude Code, to review the two files and register the Codex hook. For projects, the agent includes the `.codex/hooks.json` change in the pull request. Other sources and folders stay copy-only.

**Up to date** compares the selected files. Check the bot’s report or the pull request for registration. To run the hook, each user must trust the destination folder and [review the hook in Codex](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks). The installer leaves Claude Code settings and trust decisions untouched.

Removing a folder from the selection leaves existing copies in place. Choices are per Mac. For a paired bot, select the same folders on both Macs.

## Remove a package or undo an update

Removing a source or disabling the plugin stops checks. Installed files and earlier requests stay in place. Before making changes, check whether a request is still running. Use the source link in the original chat or pull request to identify the files for that package.

- **Bot.** Ask the same bot to compare its `skills/` folder with the linked version. Have it show you the affected files first. Back up local edits, leave shared files alone and remove only the files added for that package. To undo an update, restore the previous version from the link in the request or from your backup.
- **Project.** Close an unmerged pull request. After a merge, open a revert pull request and review the changes in both `.agents/skills/` and `.claude/skills/`. Keep changes made by others since the merge.

## How requests work

The two panels follow Orca’s language setting. They support English, Japanese, Simplified and Traditional Chinese, Korean, Spanish, French, Portuguese, Russian, Turkish and German. Other languages fall back to English. Reopen the panels after a language change. The status bar, command names and **all messages sent to bots and project agents use English**.

Requests use links to exact commits. Each repository is one package. A mixed selection labels each row **New** or **Update**. This example installs skills and registers a Codex hook.

> **Packages**
>
> - [game-dev-rta-club/agentic-stack](https://github.com/game-dev-rta-club/agentic-stack/tree/52926edb659f2ad090566b78b38cfaeff7dcedb3/skills) · [`hooks/`](https://github.com/game-dev-rta-club/agentic-stack/tree/52926edb659f2ad090566b78b38cfaeff7dcedb3/hooks)
>
> **Request**
>
> Please install all skills and accompanying files from the listed packages in this bot’s `skills/` directory.
>
> **1. Stage and verify skills**
> - For each package, run `npx --yes skills@1.13.1 add SOURCE --agent codex claude-code --copy --skill '*' --yes --no-gitignore` in a fresh temporary directory. Replace SOURCE with the first URL on that package’s line.
> - Verify the staged skills against the linked commit, including file modes. Apply only the requested files, preserve unrelated files and stop on conflicts.
> - Install and verify each requested skill as a regular, independent copy in this bot’s `skills/`. Preserve unrelated skills and the bot’s `.agents/skills` and `.claude/skills` directory links.
> - Merge only complete, verified skill entries into `skills-lock.json` at the bot root.
>
> **2. Copy additional folders**
> - Copy only the additional folders linked beside each package to the bot root, preserving their relative paths and contents. Leave other files in shared folders intact.
>
> **3. Register the Codex hook**
> - Register this for `game-dev-rta-club/agentic-stack` even if Claude Code is handling the request or the files already match.
> - Review `hooks/agentic-stack/codex-session-start.rb` and `hooks/agentic-stack/setup.rb`. Verify both against the linked commit before running anything from this folder.
> - From the bot root run `ruby hooks/agentic-stack/setup.rb`. Preserve other hooks. Do not change Claude Code settings or approve the project or hook for the user.
> - Verify that the agentic-stack SessionStart command appears exactly once in `.codex/hooks.json` for new sessions. If blocked, explain what remains.
> - The bot may link `.agents/skills` to `skills/`. Check the link target before reporting missing skills.
>
> **Report**
> - Report file installation, Codex registration and approval separately. If approval is pending or unknown, explain how to check project trust and `/hooks` in Codex.
> - Please share the result in this chat.

The receiving bot or agent needs Node.js, `npx` and access to each source to run the [skills CLI](https://github.com/vercel-labs/skills). It stages the exact revision in an empty directory, checks files and modes, then applies the requested files to the bot’s shared `skills/` or both project directories. It merges only verified entries into the root `skills-lock.json`. Extra folders are copied separately.

The plugin still compares installed files with the source’s default branch. It does not run npm or require a lockfile for existing installs. When removing or reverting a skill, review its lock entry too.

A bot receives the message as the owner. A busy bot queues it. For a project, the agent needs access to read the source, push a branch and open a PR in the target. The plugin uses the target’s default branch to check what has landed. The request asks the agent to include the source link and leave the PR open. Project updates use the same manual flow each time. No GitHub Actions workflow is added.

**Requested** means Orca accepted the request. Check the chat or PR for the result. If delivery is unclear, check the destination before choosing **Send again**. This sends a new request for that package. It does not cancel the earlier request. Use **Refresh** after installation or a merge to check the files again.

## Sources and access

- **Contents.** The first matching layout on the default branch wins. The search order is `skills/<name>/SKILL.md`, `.agents/skills/<name>/SKILL.md`, `.claude/skills/<name>/SKILL.md`, `<name>/SKILL.md`, then `SKILL.md` at the root. All skills in that layout and their accompanying files are included. A root skill uses the repository name as its folder.
- **Limits.** Up to 500 files, 2 MiB per file and 10 MiB per package. Links, submodules in a package and truncated GitHub trees are unsupported. The checks compare paths, file contents and executable bits. Changed local files may need review.
- **Trust.** Add sources you trust. Your bot or agent uses its own permissions to carry out each request. A private source can only be requested for a private project. Check who can access the target and its chats before sharing a private package.
- **Permissions.** This is an Orca `trusted-worker` plugin. Its Node.js worker runs with your OS account’s access. It reads local bot metadata and skill files and uses the Orca and GitHub CLIs. `storage:own` stores preferences, display names for bots with saved choices, requests and comparison records. `workspace:read` identifies the active workspace. `workspace:create` and `agent:launch` let a confirmed project request start an agent.
- **Local access and requests.** The worker reads IDs and names from `~/.orca/bots/*/bot.json` and compares them with the Orca CLI’s bot list. It checks files against GitHub using your signed-in `gh` account. It uses the Orca CLI to identify the owner’s home chat and, only when you ask, send the package links and instructions there. Confirming a project request creates a workspace and starts the default agent on the selected computer.
- **Bot copies.** Each bot uses its own copies. Existing skill symlinks show **Update** even if the contents match. When you request an update, the bot is asked to move those links and obsolete, unmodified skills from that package to a backup outside `skills/`. Shared files and unrelated skills stay in place. Local changes or uncertain ownership require review.
- **Paired Macs.** For a remote bot, update the plugin on both Macs and enable the same source for bots on each. The plugins compare hashes of files, links and occupied skill names via Orca’s plugin logs. Only the latest scan from a single matching plugin is used. It expires after 100 seconds. The scan omits raw names, IDs, paths and file contents. Use **Check status** to retry immediately. A remote project needs a ready Orca Git project with a matching GitHub `origin` and a default agent on the other Mac. The other Mac only needs the plugin for remote **bot** checks.
- **Settings.** Choices are per device and plugin key. When moving from a local build or a different publisher, record your settings, disable the previous copy and add the sources again. Run one copy per device to avoid duplicate notices and ambiguous remote status.

## Update the plugin

```sh
orca plugin update game-dev-rta-club.agent-package-manager
orca plugin open game-dev-rta-club.agent-package-manager --panel panel
```

Orca can automatically update the plugin itself when installed from its catalog. Installing or updating a skill package still requires your request.

## License

This community plugin is distributed under the [MIT License](LICENSE). Packages you add keep their own licenses. The project is independent of Orca and GitHub.

## Development

No build step or runtime npm dependencies are required. From the repository root, use the Orca CLI to generate local types and check the plugin.

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

Tests use temporary folders and simulated GitHub and Orca operations. They send no real messages, start no agents and open no pull requests.
