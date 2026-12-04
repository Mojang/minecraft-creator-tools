/**
 * CommandRegistry - Central registry for all CLI commands
 *
 * ARCHITECTURE DOCUMENTATION
 * ==========================
 *
 * This registry is the central hub for command management in the CLI:
 *
 * RESPONSIBILITIES:
 * 1. Hold all registered ICommand instances
 * 2. Provide lookup by command name, alias, or TaskType
 * 3. Configure Commander.js with all commands (including arguments and options)
 * 4. Capture command-line arguments when actions are invoked
 * 5. Support command categories for organized help output
 * 6. Prevent duplicate command registration
 *
 * COMMAND REGISTRATION FLOW:
 * 1. Each command file (e.g., ValidateCommand.ts) exports a singleton instance
 * 2. commands/index.ts imports all commands and calls registerAll()
 * 3. index.ts calls configureCommander() which wires all commands to Commander.js
 * 4. Commander.js parses args and calls the action handler
 * 5. Action handler captures args and sets executionTaskType
 * 6. index.ts retrieves captured state via getCapturedState()
 *
 * DATA STRUCTURES:
 * - commands: Map<string, ICommand> - Name/alias → command lookup
 * - commandsByTaskType: Map<TaskType, ICommand> - TaskType → command lookup
 * - capturedState: Holds the captured TaskType and arguments after parsing
 * - A two-word name such as "render model" places the command in a group from COMMAND_GROUPS:
 *   Commander gets a "render" group with no action and a "model" leaf beneath it.
 *   Help and pre-action guards resolve Commander objects through getForCommand(), never by
 *   leaf name alone: "model" must keep the effects and inherited options of "render model".
 * - DEPRECATED_COMMAND_NAMES adds a hidden root leaf for each old one-word name, such as
 *   "rendermodel", configured from the same ICommand as its group command, so it parses, guards,
 *   and runs exactly like "render model". A preSubcommand hook prints a deprecation warning to the
 *   program's error output (stderr) before the leaf parses, so the warning also appears with --help
 *   and usage errors. Help never lists these leaves, even with --all-commands, and help for one shows
 *   its group command's help.
 *
 * The registry enforces uniqueness:
 * - Each command name must be unique, and a two-word name must start with a known group
 * - Each TaskType can only have one command
 * - Aliases cannot conflict with command names, other aliases, or deprecated names
 *
 * RELATED FILES:
 * - ICommand.ts: Interface that all commands implement
 * - commands/index.ts: Imports and registers all command instances
 * - index.ts: Creates Commander.js program and calls configureCommander()
 * - CommandContextFactory.ts: Creates context passed to command.execute()
 *
 * CATEGORY SYSTEM:
 * Each command's metadata.category (Project, Validation, Render, ...) decides where root help lists
 * it; see CATEGORY_ORDER in CommandHelpWriter.ts. Root help lists a group once, under the category
 * in COMMAND_GROUPS, and the group's help lists its commands.
 *
 * HELP:
 * Help is rendered by CommandHelpWriter from the Commander tree built here plus each command's
 * metadata (category, examples, learnMore, globalOptionGroups). Do not use addHelpText() in a
 * command's configure(); see CommandHelpWriter.ts.
 */

import { Command, Argument } from "commander";
import { ICommand, ICommandMetadata } from "./ICommand";
import { TaskType } from "../ClUtils";
import Utilities from "../../core/Utilities";
import type { CommandHelpMetadata } from "./CommandHelpWriter";

const COMMAND_GROUPS = {
  render: {
    description: "Render models, structures, or vanilla content to images.",
    category: "Render",
    examples: [
      { command: 'mct render model mob.geo.json preview.png -i "./My Addon"' },
      { command: 'mct render structure tower.mcstructure tower.png -i "./My Addon"' },
    ],
  },
  export: {
    description: "Package add-ons or flat GameTest worlds for sharing.",
    category: "Project",
    examples: [
      { command: 'mct export addon -i "./My Addon" -o ./packages' },
      { command: 'mct export world -i "./My Addon" -o ./packages' },
    ],
  },
};

type CommandGroupName = keyof typeof COMMAND_GROUPS;

function isCommandGroup(name: string): name is CommandGroupName {
  return Object.prototype.hasOwnProperty.call(COMMAND_GROUPS, name);
}

/**
 * The one-word names the render and export commands had before their groups existed, with the command each one runs.
 * They stay hidden, print a deprecation warning, and are removed in Creator Tools 0.23.0.
 */
export const DEPRECATED_COMMAND_NAMES: Readonly<Record<string, string>> = {
  rendermodel: "render model",
  rm: "render model",
  renderstructure: "render structure",
  renstruct: "render structure",
  renderst: "render structure",
  rendervanilla: "render vanilla",
  rv: "render vanilla",
  renderbatch: "render batch",
  rb: "render batch",
  exportaddon: "export addon",
  exportworld: "export world",
};

function isDeprecatedCommandName(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(DEPRECATED_COMMAND_NAMES, name);
}

/** The warning for running a command by a name in DEPRECATED_COMMAND_NAMES. */
export function formatDeprecatedCommandWarning(name: string): string {
  return (
    `Warning: \`mct ${name}\` is deprecated and will be removed in Creator Tools 0.23.0. ` +
    `Use \`mct ${DEPRECATED_COMMAND_NAMES[name]}\` instead.`
  );
}

/** The words of a command name as users type them: ["validate"], or ["render", "model"] in a group. */
export function getCommandPath(name: string): string[] {
  return name.split(" ");
}

/**
 * Captured state from Commander action handlers.
 * This replaces the global variables previously used in index.ts.
 */
export interface ICapturedCommandState {
  /** The TaskType of the command that was invoked */
  taskType: TaskType;

  /**
   * Captured positional arguments, keyed by contextField.
   * e.g., { mode: 'retail', type: 'block', newName: 'MyProject' }
   */
  args: Record<string, string | undefined>;

  /**
   * Command-specific options from the command's action handler.
   * e.g., { slot: '1', preview: './preview.png' }
   */
  commandOptions: Record<string, any>;
}

/**
 * CommandRegistry manages all CLI commands.
 */
export class CommandRegistry {
  private commands: Map<string, ICommand> = new Map();
  private commandsByTaskType: Map<TaskType, ICommand> = new Map();
  private commanderCommands = new WeakMap<Command, ICommand>();
  private commanderGroups = new WeakMap<Command, CommandHelpMetadata>();
  private deprecatedCommanders = new WeakMap<Command, string>();

  /** Captured state after Commander parses and executes an action */
  private capturedState: ICapturedCommandState = {
    taskType: TaskType.noCommand,
    args: {},
    commandOptions: {},
  };

  /**
   * Register a command with the registry.
   * @param command The command to register
   */
  register(command: ICommand): void {
    const { name, taskType, aliases } = command.metadata;
    const path = getCommandPath(name);

    if (path.length > 2 || (path.length === 2 && !isCommandGroup(path[0]))) {
      throw new Error(`Command '${name}' must be one word, or a group from COMMAND_GROUPS and one word`);
    }

    const lowerName = name.toLowerCase();

    // Register by name
    if (this.commands.has(lowerName)) {
      throw new Error(`Command '${name}' is already registered`);
    }
    if (isDeprecatedCommandName(lowerName)) {
      throw new Error(`Command '${name}' conflicts with a deprecated command name`);
    }
    this.commands.set(lowerName, command);

    // Register by task type
    if (this.commandsByTaskType.has(taskType)) {
      throw new Error(`TaskType ${taskType} is already registered`);
    }
    this.commandsByTaskType.set(taskType, command);

    // Register aliases. In a group, an alias replaces the last word, so it's stored with the group.
    if (aliases) {
      const prefix = path.slice(0, -1).join(" ");
      for (const alias of aliases) {
        const lowerAlias = (prefix ? `${prefix} ${alias}` : alias).toLowerCase();
        if (this.commands.has(lowerAlias) || isDeprecatedCommandName(lowerAlias)) {
          throw new Error(`Command alias '${alias}' conflicts with existing command`);
        }
        this.commands.set(lowerAlias, command);
      }
    }
  }

  /**
   * Register multiple commands.
   * @param commands Array of commands to register
   */
  registerAll(commands: ICommand[]): void {
    for (const command of commands) {
      this.register(command);
    }
  }

  /**
   * Get a command by name or alias.
   * @param name Command name or alias
   * @returns The command, or undefined if not found
   */
  get(name: string): ICommand | undefined {
    return this.commands.get(name.toLowerCase());
  }

  /**
   * Get a command by TaskType.
   * @param taskType The task type
   * @returns The command, or undefined if not found
   */
  getByTaskType(taskType: TaskType): ICommand | undefined {
    return this.commandsByTaskType.get(taskType);
  }

  /** Resolve a parsed leaf to its implementation, including commands in a group. */
  getForCommand(command: Command): ICommand | undefined {
    return this.commanderCommands.get(command);
  }

  /** Help metadata for a Commander command: a registered command's metadata, or a group's. */
  getHelpMetadata(command: Command): CommandHelpMetadata | undefined {
    const metadata = this.getForCommand(command)?.metadata;
    const deprecatedName = this.deprecatedCommanders.get(command);
    if (metadata && deprecatedName) {
      return { ...metadata, deprecatedFor: DEPRECATED_COMMAND_NAMES[deprecatedName] };
    }
    return metadata ?? this.commanderGroups.get(command);
  }

  /**
   * Check if a command is registered.
   * @param name Command name or alias
   */
  has(name: string): boolean {
    return this.commands.has(name.toLowerCase());
  }

  /**
   * Get all registered commands (unique, no aliases).
   */
  getAll(): ICommand[] {
    // Use a Set to deduplicate (aliases point to same command)
    const unique = new Set<ICommand>();
    for (const command of this.commands.values()) {
      unique.add(command);
    }
    return Array.from(unique);
  }

  /**
   * Get all commands in a category.
   * @param category Category name
   */
  getByCategory(category: string): ICommand[] {
    return this.getAll().filter((cmd) => cmd.metadata.category === category);
  }

  /**
   * Get all unique categories.
   */
  getCategories(): string[] {
    const categories = new Set<string>();
    for (const command of this.getAll()) {
      categories.add(command.metadata.category);
    }
    return Array.from(categories).sort();
  }

  /**
   * Get all command metadata (for help generation).
   */
  getAllMetadata(): ICommandMetadata[] {
    return this.getAll().map((cmd) => cmd.metadata);
  }

  /**
   * Reset captured state. Called before parsing a new command line.
   */
  resetCapturedState(): void {
    this.capturedState = {
      taskType: TaskType.noCommand,
      args: {},
      commandOptions: {},
    };
  }

  /**
   * Get the captured state after Commander has parsed and executed an action.
   */
  getCapturedState(): ICapturedCommandState {
    return this.capturedState;
  }

  /**
   * Configure a Commander.js program with all registered commands.
   *
   * This method:
   * 1. Creates a Commander command for each registered ICommand, inside its group for a
   *    two-word name such as "render model" (creating the group the first time)
   * 2. Adds arguments from metadata.arguments[]
   * 3. Adds aliases from metadata.aliases[]
   * 4. Calls command.configure() for custom options
   * 5. Sets up action handler to capture args and taskType
   * 6. Adds a hidden root leaf for each name in DEPRECATED_COMMAND_NAMES
   *
   * @param program The Commander.js program instance
   */
  configureCommander(program: Command): void {
    const groups = new Map<CommandGroupName, Command>();
    for (const command of this.getAll()) {
      const { name, aliases, debugOnly, internal } = command.metadata;

      // Skip debug-only commands unless in debug mode
      if (debugOnly && !Utilities.isDebug) {
        continue;
      }

      const path = getCommandPath(name);
      // register() only accepts a two-word name whose first word is in COMMAND_GROUPS.
      const parent = path.length > 1 ? this.ensureGroup(program, groups, path[0] as CommandGroupName) : program;
      const cmd = parent.command(path[path.length - 1], { hidden: !!internal });

      // Add aliases
      if (aliases && aliases.length > 0) {
        cmd.aliases(aliases);
      }

      this.configureLeaf(cmd, command);
    }

    // Hidden root leaves for the deprecated names, configured from their group command's ICommand.
    for (const [name, target] of Object.entries(DEPRECATED_COMMAND_NAMES)) {
      const command = this.get(target);
      if (command) {
        const cmd = program.command(name, { hidden: true });
        this.deprecatedCommanders.set(cmd, name);
        this.configureLeaf(cmd, command);
      }
    }

    // Warn before the leaf parses, so --help and usage errors warn too. The program's error output is
    // stderr (tests capture it), which keeps stdout clean for --json records and `render batch --stdin`
    // frames, and still reaches scripts that pass -q.
    program.hook("preSubcommand", (_program, subcommand) => {
      const deprecatedName = this.deprecatedCommanders.get(subcommand);
      if (deprecatedName) {
        program.configureOutput().writeErr?.(formatDeprecatedCommandWarning(deprecatedName) + "\n");
      }
    });
  }

  /** The Commander command for a group, which has help but no action. */
  private ensureGroup(program: Command, groups: Map<CommandGroupName, Command>, name: CommandGroupName): Command {
    let group = groups.get(name);
    if (!group) {
      const metadata = COMMAND_GROUPS[name];
      group = program.command(name).description(metadata.description);
      groups.set(name, group);
      this.commanderGroups.set(group, {
        ...metadata,
        globalOptionGroups: [],
        omitProcessOptions: true,
      });
    }
    return group;
  }

  private configureLeaf(cmd: Command, command: ICommand): void {
    const { description, arguments: argDefs, taskType } = command.metadata;
    cmd.description(description);
    this.commanderCommands.set(cmd, command);

    if (argDefs) {
      for (const argDef of argDefs) {
        const argName = argDef.required ? `<${argDef.name}>` : `[${argDef.name}]`;
        const arg = new Argument(argName, argDef.description);

        if (argDef.choices) {
          arg.choices(argDef.choices);
        }

        if (argDef.defaultValue !== undefined) {
          arg.default(argDef.defaultValue, argDef.defaultDescription);
        }

        cmd.addArgument(arg);
      }
    }

    command.configure(cmd);

    cmd.action((...actionArgs: any[]) => {
      // Commander passes positional args first, then options, then the Command object.
      const numArgs = argDefs?.length ?? 0;
      const positionalArgs = actionArgs.slice(0, numArgs);
      const cmdOptions = numArgs < actionArgs.length - 1 ? actionArgs[numArgs] : {};

      this.capturedState.taskType = taskType;
      this.capturedState.args = {};
      this.capturedState.commandOptions = cmdOptions;

      if (argDefs) {
        for (let i = 0; i < argDefs.length; i++) {
          const argDef = argDefs[i];
          const value = positionalArgs[i];

          if (argDef.contextField && value !== undefined) {
            this.capturedState.args[argDef.contextField] = value;
          }
        }
      }
    });
  }
}

/**
 * Global command registry instance.
 * Commands register themselves here on import.
 */
export const commandRegistry = new CommandRegistry();
