# Orca Agent Package Manager

English · [日本語](README.ja.md)

See which skill packages are missing or out of date in the bot or project you have open in Orca. Choose what to install, update or skip, then send one request. **The plugin checks automatically. You decide when to make changes.**

![Packages panel with one new package and one update selected for a bot](docs/packages.png)

| Where you work | What your request does |
| --- | --- |
| Bot | Sends one message to the bot’s home chat asking it to install the selected skills and accompanying files in its `skills/` folder. |
| GitHub project | Starts the default agent in a new workspace. It asks for one pull request per package covering both `.agents/skills/` and `.claude/skills/`. You review and merge the changes. |

## Install

Use Orca 1.4.314 or later on macOS, with the Orca CLI, Git, Node.js and [GitHub CLI](https://cli.github.com/). Check that `gh` is signed in to an account that can read the repositories you intend to use.

```sh
gh auth status
orca plugin install game-dev-rta-club/orca-agent-package-manager
```

Orca will show the publisher, version and requested permissions. Check that the publisher is **game-dev-rta-club**. If you approve, run the exact `--approve` command Orca prints on your Mac. You can [review the worker](src/worker.mjs) before granting access.

## Try a package

1. Open **Packages** in Orca’s right sidebar. A new installation has no sources. Choose **Add repository** and enter a trusted GitHub repository as `owner/repo` or its HTTPS URL. For example, [game-dev-rta-club/agentic-stack](https://github.com/game-dev-rta-club/agentic-stack) contains skills for planning work with an agent.
2. For each source, **Automatically link bots** starts on. Turn on **Automatically link projects** to check GitHub projects too. Use the bell to return to notifications.
3. Open a bot or a project. Check its name at the top. Select **Install**, **Update** or **Skip** for each package. Review the source and versions under **…**.
4. Select **Ask bot to install** or **Ask agent to install**. The button covers both new installs and updates. Only the visible selection is submitted. If you skip every package, **Save skipped items** records your choices without sending a request.

![Individual repository settings for bots and projects](docs/settings.png)

**Skip** on a new package turns off further notices for that destination. On an update, it only skips that version. Open **Installation status** to resume notices or undo a skip. In **Settings → Configured chats**, remove a saved choice with **−** to be asked again. Removing a source leaves installed files in place.

## How requests work

The two panels follow Orca’s language setting. They support English, Japanese, Simplified and Traditional Chinese, Korean, Spanish, French, Portuguese, Russian, Turkish and German. Other languages fall back to English. Reopen the panels after a language change. The status bar, command names and **all messages sent to bots and project agents use English**.

Requests use links to exact commits. Each repository is one package. A mixed selection labels each row **New** or **Update**. For example, a single installation looks like this.

> **Packages**
>
> - [game-dev-rta-club/agentic-stack](https://github.com/game-dev-rta-club/agentic-stack/tree/2310b39102e3f5a72957d73d565f79431c3e89f8/skills)
>
> **Request**
>
> Please install all skills and accompanying files from the listed packages in this bot’s `skills/` directory.
>
> Please share the result in this chat.

A bot receives the message as the owner. A busy bot queues it. For a project, the agent needs access to read the source, push a branch and open a PR in the target. The plugin uses the target’s default branch to check what has landed. The request asks the agent to include the source link and leave the PR open. Project updates use the same manual flow each time. No GitHub Actions workflow is added.

**Requested** means Orca accepted the request. Check the chat or PR for the result. If delivery is unclear, check the destination before choosing **Send again**. This sends a new request for that package. It does not cancel the earlier request. Use **Refresh** after installation or a merge to check the files again.

## Sources and access

- **Contents.** The first matching layout on the default branch wins. The search order is `skills/<name>/SKILL.md`, `.agents/skills/<name>/SKILL.md`, `.claude/skills/<name>/SKILL.md`, `<name>/SKILL.md`, then `SKILL.md` at the root. All skills in that layout and their accompanying files are included. A root skill uses the repository name as its folder.
- **Limits.** Up to 500 files, 2 MiB per file and 10 MiB per package. Links, submodules in a package and truncated GitHub trees are unsupported. The checks compare paths, file contents and executable bits. Changed local files may need review.
- **Trust.** Add sources you trust. Your bot or agent chooses how to carry out each request with its own permissions. A private source can only be requested for a private project. Check who can access the target and its chats before sharing a private package.
- **Permissions.** This is an Orca `trusted-worker` plugin. Its Node.js worker runs with your OS account’s access. It reads local bot metadata and skill files and uses the Orca and GitHub CLIs. `storage:own` stores preferences, requests and comparison records. `workspace:read` identifies the active workspace. `workspace:create` and `agent:launch` let a confirmed project request start an agent.
- **Paired Macs.** For a remote bot, enable the same source for bots on both Macs. The plugins compare short-lived hashes via Orca’s plugin logs. Bot names, paths and file contents are omitted from these scan records. If the result is missing or stale, use **Check status**. A remote project needs a ready Orca Git project with a matching GitHub `origin` and a default agent on the other Mac. The other Mac only needs the plugin for remote **bot** checks.
- **Settings.** Choices are per device and plugin key. When moving from a local build or a different publisher, record your settings, disable the previous copy and add the sources again. Run one copy per device to avoid duplicate notices and ambiguous remote status.

## Update the plugin

```sh
orca plugin update game-dev-rta-club.agent-package-manager
orca plugin open game-dev-rta-club.agent-package-manager --panel panel
```

## Development

No build step or runtime npm dependencies are required. From the repository root, use the Orca CLI to generate local types and check the plugin.

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

Tests use temporary folders and simulated GitHub and Orca operations. They send no real messages, start no agents and open no pull requests.
