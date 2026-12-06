# Codex → Flarum Sync

[简体中文](#简体中文) · [MIT License](LICENSE)

Archive completed Codex replies as Flarum posts. The local `Stop` hook creates one discussion per Codex session and appends one reply per subsequent turn. Repeated hook events for the same turn are deduplicated. The plugin uses the Flarum REST API and requires no npm packages or MCP server.

## Install

1. Install Node.js 24 or later and make `node` available on the PATH inherited by Codex. Use a Codex desktop build that supports manually installed plugin hooks and exposes `turn_id` and `last_assistant_message` on `Stop` events.
2. Run `codex plugin marketplace add back81192/codex-flarum-sync`. For source development, clone this repo and run `codex plugin marketplace add .` from the checkout. You can also open the checkout itself as a Codex project to use its repo-scoped marketplace.
3. Restart Codex, open the Plugins Directory, select **Flarum Sync**, and install the plugin. Review the hook command and trust it in Codex's hook review UI. A newer version may require review again.
4. Copy [`config.example.json`](config.example.json) to `~/.codex-flarum-sync/config.json` (`%USERPROFILE%\.codex-flarum-sync\config.json` on Windows). Set `forumUrl` to the forum home URL, including any subdirectory, and `tagIds` to the numeric IDs of existing tags, written as strings. Set `projects` to the absolute paths that may sync. The plugin includes their subdirectories. Use a dedicated forum account and check the destination tag's visibility in Flarum.
5. Set `FLARUM_API_TOKEN` in the environment inherited by Codex. Use a Flarum REST access token or API key. Set `flarumUserId` for an API key that requires `userId`, or leave it `null` for an account access token. Restart Codex after changing its inherited environment. The existing OAuth access token for a Flarum MCP connector may have a different format or scope. See the [Flarum REST authentication guide](https://docs.flarum.org/rest-api/#authentication).
6. Set `enabled` to `true` and send a harmless test prompt in an approved project. After the answer finishes, check the tag for a new discussion. A second reply in the same Codex session should appear in that discussion.

On Windows PowerShell, the following stores the token in your user environment so a newly launched Codex process can inherit it. `-MaskInput` requires PowerShell 7.2 or later. User environment variables are readable by processes running under your account.

```powershell
$forumToken = Read-Host 'Flarum REST token' -MaskInput
[Environment]::SetEnvironmentVariable('FLARUM_API_TOKEN', $forumToken, 'User')
Remove-Variable forumToken
```

## What gets posted

- The default body contains the assistant's answer from the hook. Set `includeUserPrompt` to `true` to also read matching user text from the local transcript when its format permits an exact turn match. The plugin posts literal text and omits attachments and tool records. Long messages are truncated with an inline marker. This is a text archive, with no historical backfill.
- Every configured project may send real conversation text to the selected tags. Keep the project allowlist narrow and use a tag with the forum permissions you intend. Check the actual forum settings before enabling. `enabled: false` pauses new collection and posting.
- Pending message bodies and delivery receipts are stored in `outbox.sqlite` next to the config. The plugin clears a queued body after it records success. Keep that directory private and retain its database to preserve the session-to-discussion mapping. Changing the URL, tags, or configured user ID starts a separate destination. `CODEX_FLARUM_CONFIG` can override the config path for a separate profile.

## Inspect and recover deliveries

From this checkout, with the same config and token as the running plugin:

```sh
node plugins/flarum-sync/hooks/sync.mjs status
node plugins/flarum-sync/hooks/sync.mjs flush
```

An explicit API rejection remains queued for the next successful attempt. If an error leaves it unclear whether Flarum received the post, that session pauses at the affected turn. Check the turn marker in the forum first. If the post exists, use `reconcile <marker> <discussion-id>` to record it. If you confirm the post is absent, use `reconcile <marker> retry`, then run `flush`. After a process crash, wait at least one minute before reconciling a `sending` entry. `status` shows delivery metadata without printing message bodies.

```sh
node plugins/flarum-sync/hooks/sync.mjs reconcile <marker> <discussion-id>
node plugins/flarum-sync/hooks/sync.mjs reconcile <marker> retry
```

Run the integration tests with `node --test`. They start a mock Flarum server on loopback and exercise the hook entry point over stdin. See the official [Codex hook documentation](https://learn.chatgpt.com/docs/hooks#stop) and [local plugin installation guide](https://developers.openai.com/plugins/build/plugins#install-a-local-plugin-manually) for platform behavior.

## 简体中文

这是一个手动安装的 Codex 桌面端插件。每轮答复完成后，`Stop` Hook 会把答复发到 Flarum。同一个 Codex 会话对应一个论坛主题，后续轮次以回复追加。插件默认关闭，只处理你明确配置的项目目录。

1. 安装 Node.js 24 或更高版本，确保 Codex 能找到 `node`。运行 `codex plugin marketplace add back81192/codex-flarum-sync`，重启 Codex 后在插件目录选择 **Flarum Sync** 安装，并在 Codex 中审查和信任 Hook。
2. 将 [`config.example.json`](config.example.json) 复制到 `%USERPROFILE%\.codex-flarum-sync\config.json`。填写 `forumUrl`、Flarum 标签的数字 ID `tagIds` 和允许同步的绝对项目路径 `projects`。建议为归档单独设一个私有标签，并先在论坛里确认访问权限。
3. 将 Flarum REST 令牌设置为 `FLARUM_API_TOKEN`。需要指定发帖身份的 API Key 可以设置 `flarumUserId`。完全退出并重启 Codex，确认进程继承了新环境变量，再将配置中的 `enabled` 改为 `true`。
4. 默认同步助理答复正文。将 `includeUserPrompt` 设为 `true` 可在本地会话记录能准确匹配轮次时同时发出用户原文。插件以纯文本块发帖，超长内容会截断，并在贴内标明。当前版本按新完成的轮次同步。
5. 在允许同步的项目里发送两条无敏感内容的测试消息，检查论坛中是否出现一个主题和一条跟帖。遇到网络异常时，可用上述 `status`、`reconcile` 和 `flush` 命令核对并补发。
