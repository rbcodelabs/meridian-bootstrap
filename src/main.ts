import { App, ButtonComponent, Modal, Plugin, requestUrl } from 'obsidian';

// ── Types ────────────────────────────────────────────────────────────────────

interface MeridianConfig {
  communityPlugins?: string[];
  githubPlugins?: string[];
}

interface PluginData {
  bootstrapped?: boolean;
}

interface CommunityRegistryEntry {
  id: string;
  name: string;
  repo: string;
}

interface GithubRelease {
  assets: Array<{ name: string; browser_download_url: string }>;
}

type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

interface InstallStep {
  id: string;
  label: string;
  status: StepStatus;
  detail?: string;
}

// ── Plugin ───────────────────────────────────────────────────────────────────

export default class MeridianBootstrapPlugin extends Plugin {
  private pluginData: PluginData = {};

  async onload() {
    this.pluginData = (await this.loadData()) ?? {};
    if (this.pluginData.bootstrapped) return;

    this.app.workspace.onLayoutReady(() => {
      this.runBootstrap();
    });
  }

  onunload() {}

  // ── Bootstrap orchestrator ────────────────────────────────────────────────

  private async runBootstrap() {
    const config = await this.readConfig();
    if (!config) return;

    const communityPlugins = config.communityPlugins ?? [];
    const githubPlugins = config.githubPlugins ?? [];
    if (communityPlugins.length === 0 && githubPlugins.length === 0) return;

    const steps: InstallStep[] = [
      ...communityPlugins.map(id => ({ id, label: id, status: 'pending' as StepStatus })),
      ...githubPlugins.map(repo => ({
        id: repo,
        label: repo.split('/')[1],
        status: 'pending' as StepStatus,
      })),
    ];

    const modal = new BootstrapModal(this.app, steps);
    modal.open();

    // Fetch community registry once upfront
    let registry: CommunityRegistryEntry[] = [];
    if (communityPlugins.length > 0) {
      try {
        const res = await requestUrl(
          'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json'
        );
        registry = res.json as CommunityRegistryEntry[];
      } catch (e) {
        console.error('meridian-bootstrap: failed to fetch community registry', e);
      }
    }

    // Install community plugins
    for (const id of communityPlugins) {
      modal.updateStep(id, 'running');
      try {
        const entry = registry.find(e => e.id === id);
        if (!entry) {
          modal.updateStep(id, 'failed', 'Not in registry');
          continue;
        }
        await this.installFromGitHub(entry.repo, id);
        await this.activatePlugin(id);
        modal.updateStep(id, 'done');
      } catch (e) {
        modal.updateStep(id, 'failed', String(e));
        console.error(`meridian-bootstrap: failed to install community plugin ${id}`, e);
      }
    }

    // Install GitHub plugins
    for (const repo of githubPlugins) {
      modal.updateStep(repo, 'running');
      try {
        const pluginId = await this.getPluginId(repo);
        await this.installFromGitHub(repo, pluginId);
        await this.activatePlugin(pluginId);
        modal.updateStep(repo, 'done');
      } catch (e) {
        modal.updateStep(repo, 'failed', String(e));
        console.error(`meridian-bootstrap: failed to install GitHub plugin ${repo}`, e);
      }
    }

    // Seed BRAT so it owns future updates for the GitHub plugins
    await this.seedBrat(githubPlugins);

    // Mark complete
    this.pluginData.bootstrapped = true;
    await this.saveData(this.pluginData);

    modal.showDone();
  }

  // ── Installation helpers ──────────────────────────────────────────────────

  private async readConfig(): Promise<MeridianConfig | null> {
    try {
      const text = await this.app.vault.adapter.read('.obsidian/meridian.json');
      return JSON.parse(text) as MeridianConfig;
    } catch {
      console.log('meridian-bootstrap: .obsidian/meridian.json not found — skipping');
      return null;
    }
  }

  private async getPluginId(repo: string): Promise<string> {
    const res = await requestUrl(
      `https://raw.githubusercontent.com/${repo}/HEAD/manifest.json`
    );
    return (res.json as { id: string }).id;
  }

  private async installFromGitHub(repo: string, pluginId: string): Promise<void> {
    const releaseRes = await requestUrl(
      `https://api.github.com/repos/${repo}/releases/latest`
    );
    const release = releaseRes.json as GithubRelease;

    const assetMap: Record<string, string> = {};
    for (const asset of release.assets) {
      assetMap[asset.name] = asset.browser_download_url;
    }

    const pluginDir = `.obsidian/plugins/${pluginId}`;
    const adapter = this.app.vault.adapter;

    if (!(await adapter.exists(pluginDir))) {
      await adapter.mkdir(pluginDir);
    }

    for (const filename of ['main.js', 'manifest.json', 'styles.css']) {
      const url = assetMap[filename];
      if (!url) continue;
      const res = await requestUrl({ url, throw: false });
      if (res.status === 200) {
        await adapter.writeBinary(`${pluginDir}/${filename}`, res.arrayBuffer);
      }
    }
  }

  private async activatePlugin(id: string): Promise<void> {
    // Add to community-plugins.json
    let enabled: string[] = [];
    try {
      const raw = await this.app.vault.adapter.read('.obsidian/community-plugins.json');
      enabled = JSON.parse(raw) as string[];
    } catch { /* file may not exist yet */ }

    if (!enabled.includes(id)) {
      enabled.push(id);
      await this.app.vault.adapter.write(
        '.obsidian/community-plugins.json',
        JSON.stringify(enabled, null, 2)
      );
    }

    // Load and enable via internal API (widely used pattern in community plugins)
    const plugins = (this.app as any).plugins; // eslint-disable-line @typescript-eslint/no-explicit-any
    await plugins.loadPlugin(id);
    await plugins.enablePlugin(id);
  }

  private async seedBrat(githubPlugins: string[]): Promise<void> {
    if (githubPlugins.length === 0) return;

    const bratDataPath = '.obsidian/plugins/obsidian42-brat/data.json';
    let bratData: Record<string, any> = { // eslint-disable-line @typescript-eslint/no-explicit-any
      pluginList: [],
      pluginSubListFrozenVersion: [],
      updateAtStartup: true,
      enableAfterInstall: true,
      loggingEnabled: false,
      notificationsEnabled: true,
    };

    try {
      const existing = await this.app.vault.adapter.read(bratDataPath);
      bratData = JSON.parse(existing);
    } catch { /* BRAT data.json may not exist yet */ }

    const existingRepos = new Set<string>(bratData.pluginList ?? []);
    for (const repo of githubPlugins) {
      if (!existingRepos.has(repo)) {
        bratData.pluginList.push(repo);
        (bratData.pluginSubListFrozenVersion as any[]).push({ repo, version: 'latest' });
      }
    }

    try {
      await this.app.vault.adapter.write(bratDataPath, JSON.stringify(bratData, null, 2));
    } catch (e) {
      console.warn('meridian-bootstrap: could not seed BRAT data.json', e);
    }
  }
}

// ── Modal ────────────────────────────────────────────────────────────────────

class BootstrapModal extends Modal {
  private steps: InstallStep[];
  private stepEls = new Map<string, { icon: HTMLElement; detail: HTMLElement }>();

  constructor(app: App, steps: InstallStep[]) {
    super(app);
    this.steps = steps;
    this.modalEl.addClass('meridian-bootstrap-modal');
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: 'Setting up your vault' });
    contentEl.createEl('p', {
      text: 'Installing plugins — this only happens once.',
      cls: 'setting-item-description',
    });

    const list = contentEl.createDiv({ cls: 'meridian-steps' });

    for (const step of this.steps) {
      const row = list.createDiv({ cls: 'meridian-step' });
      const icon = row.createSpan({ cls: 'meridian-step-icon', text: '·' });
      row.createSpan({ cls: 'meridian-step-name', text: step.label });
      const detail = row.createSpan({ cls: 'meridian-step-detail' });
      this.stepEls.set(step.id, { icon, detail });
    }
  }

  updateStep(id: string, status: StepStatus, detail?: string) {
    const els = this.stepEls.get(id);
    if (!els) return;

    const icons: Record<StepStatus, string> = {
      pending: '·',
      running: '⏳',
      done: '✅',
      failed: '❌',
      skipped: '–',
    };
    els.icon.textContent = icons[status];
    if (detail) els.detail.textContent = detail;
  }

  showDone() {
    const { contentEl } = this;

    const msg = contentEl.createDiv({ cls: 'meridian-done-message' });
    msg.createEl('strong', { text: 'All done! ' });
    msg.appendText('Please restart Obsidian to finish activating your plugins.');

    new ButtonComponent(contentEl)
      .setButtonText('OK')
      .setCta()
      .setClass('meridian-restart-btn')
      .onClick(() => this.close());
  }

  onClose() {
    this.contentEl.empty();
    this.stepEls.clear();
  }
}
