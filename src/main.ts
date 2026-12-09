import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";

interface MyPluginSettings {
  exampleSetting: string;
}

const DEFAULT_SETTINGS: MyPluginSettings = {
  exampleSetting: "default",
};

export default class MyPlugin extends Plugin {
  settings: MyPluginSettings = { ...DEFAULT_SETTINGS };

  async onload() {
    await this.loadSettings();

    this.addRibbonIcon("dice", "Meu Plugin Obsidian", () => {
      new Notice("Plugin ativo!");
    });

    this.addCommand({
      id: "exemplo-comando",
      name: "Executar comando de exemplo",
      callback: () => {
        new Notice(`Configuração atual: ${this.settings.exampleSetting}`);
      },
    });

    this.addSettingTab(new MyPluginSettingTab(this.app, this));
  }

  onunload() {}

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class MyPluginSettingTab extends PluginSettingTab {
  plugin: MyPlugin;

  constructor(app: App, plugin: MyPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Configuração de exemplo")
      .setDesc("Altere este valor de teste.")
      .addText((text) =>
        text
          .setPlaceholder("Digite algo...")
          .setValue(this.plugin.settings.exampleSetting)
          .onChange(async (value) => {
            this.plugin.settings.exampleSetting = value;
            await this.plugin.saveSettings();
          })
      );
  }
}
