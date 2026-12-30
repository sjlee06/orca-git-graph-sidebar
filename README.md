# Git Graph Sidebar

Browse commits in Orca's sidebar and select one to see the files it changed. I built Git Graph Sidebar because I liked the compact sidebar in [Git Graph for Herdr](https://github.com/rabeeh-ta/herdr-git-graph/tree/v0.3.3) and wanted to review files and local changes in Orca's own tabs.

![Git Graph Sidebar showing a selected merge, its parents, and the files it changed in the sample Trail Notes repository.](docs/git-graph.png)

## Install

You need the Orca desktop app (1.4.327 or later) and local Git. To install from GitHub with the `orca` CLI, run:

```sh
orca plugin install sjlee06/orca-git-graph-sidebar
```

In the community marketplace under **Settings → Plugins**, search for **Git Graph Sidebar** and select **Install**. Choose `sjlee06.git-graph` from [the `orca-git-graph-sidebar` repository](https://github.com/sjlee06/orca-git-graph-sidebar).

**Upgrading from `sjlee06.commit-lanes`:** The [previous repository](https://github.com/sjlee06/orca-git-graph) keeps the old releases. Orca does not update the old ID to `sjlee06.git-graph` or transfer its approval. To switch, install the new plugin separately and review and approve it in Orca.

Review the `workspace:read` and `workspace:write` permissions before approving: Git Graph Sidebar runs a trusted Node.js worker with your account's access to the machine. With the CLI, rerun the command Orca prints only if you trust the code.

## Browse commits

Open a local Git workspace, select **Git Graph Sidebar** in the right sidebar, and click a commit to see its changed files.

Under **Project**, **Follow focus** tracks the active workspace by default. Select a registered local worktree to keep its graph visible as you switch workspaces.

- **Commit or comparison:** Click a filename to open the current working-tree file in Orca. Click **±** for the historical diff in the sidebar. If the current file is missing, the filename opens that diff instead.
- **Uncommitted changes:** Click a filename for Orca's Diff tab or **↗** for the editor. If Orca can't open the diff, it appears in the sidebar.

Opening an Orca tab for another worktree switches to that workspace and keeps your chat open.

**Refresh Git history** rereads local commits and changes. **Fetch** runs `git fetch` on demand and refreshes the graph on success. Fetch can update remote-tracking refs and tags without changing your working files.

## License

The layout and `src/lanes.mjs` come from Git Graph for Herdr v0.3.3 by Rabeeh T A. See the [MIT license](LICENSE) for the original 2026 copyright notice.
