const fs = require('fs');
const path = require('path');
const { Events, MessageFlags } = require('discord.js');
const { saveStateFile } = require('./stateFile');
const {
  MIN_HOURS,
  MAX_HOURS,
  reliefPanel,
  hoursModal,
  allHoursModal,
  bookingAsk,
  claimMessages,
  choiceModal,
  parseHours,
  parseZulu,
  zuluNow,
  requestPanel,
  ironMicPanel,
  helpAlertPanel,
  helpAlertEmbed,
  requestModal,
  requestAlert, reliefPing,
  alertStatus,
} = require('./panels');
const { alertRolesByCode, certificationsOf, heldCodes, optInAction, alertRolesFor, meetsRequirements, requirementsText, areaKeyFor, signoffsDue, signoffDone, signoffKey, bookedAfter, sessionFor, staffingOptionsFor, positionLabels } = require('./credentials');
const { resolvePosition } = require('./names');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SWEEP_MS = 30_000; // expired roles come off within this long
const HANDOVER_MS = 5 * MINUTE;

// The alert roles, grouped by area. Each area's roles come from its own setting.
const REQUEST_AREAS = [
  { key: 'cab', label: 'CAB', setting: 'CAB_ROLES' },
  { key: 'tracon', label: 'TRACON', setting: 'TRACON_ROLES' },
  { key: 'enroute', label: 'ENROUTE', setting: 'ENROUTE_ROLES' },
];

/**
 * "S Ground:123, A Ground:456" -> [{ label: 'S Ground', roleId: '123' }, ...].
 * The label is what the menu or form shows; the ID is the role it hands out or pings.
 */
function parseRoles(value, setting = 'RELIEF_ROLES') {
  return (value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const i = entry.lastIndexOf(':');
      const label = entry.slice(0, i).trim();
      const roleId = entry.slice(i + 1).trim();
      if (i < 1 || !label || !/^\d+$/.test(roleId)) throw new Error(`${setting} entry "${entry}" should look like "S Ground:123456789"`);
      return { label, roleId };
    });
}

/**
 * What picking an option in a relief position's menu does.
 * Temporary always sets a new time. Permanent when you already have it opts out, as does "Opt out".
 * A role with no record (e.g. added by hand) counts as permanent.
 * @param {boolean} hasRole
 * @param {{ duration: string }|undefined} grant the stored assignment, if any
 * @param {'temp'|'perm'|'off'} choice the option picked
 * @returns {'add'|'change'|'remove'|'none'}
 */
function reliefAction(hasRole, grant, choice) {
  if (choice === 'off') return hasRole ? 'remove' : 'none';
  if (!hasRole) return 'add';
  if (choice === 'perm') return (grant?.duration ?? 'perm') === 'perm' ? 'remove' : 'change';
  return 'change';
}

/** The request areas that have roles set, each with its parsed roles. */
function parseAreas(env) {
  return REQUEST_AREAS.map((a) => ({ key: a.key, label: a.label, roles: parseRoles(env[a.setting], a.setting) })).filter(
    (a) => a.roles.length,
  );
}

/** Grants (or alerts) whose time is up. */
function expiredGrants(grants, now) {
  return Object.entries(grants).filter(([, g]) => g.expiresAt != null && g.expiresAt <= now);
}

/**
 * Whether a message's components (as JSON) are one of the panels: any relief or request menu, or the
 * Iron Mic button. Request alerts can share the panel channel, so they must not match.
 */
function isPanelMessage(components) {
  const walk = (c) => /^(relief:role:|relief:optin$|request:area:|request:(break|staffing)$|ironmic:toggle$|helpalert:toggle$)/.test(c.custom_id ?? '') || (c.components ?? []).some(walk);
  return components.some(walk);
}

const unix = (ms) => Math.floor(ms / 1000);

class Notifications {
  /**
   * @param {import('discord.js').Client} client
   * @param {{ panelChannelId: string, alertChannelId: string, positions: {label: string, roleId: string}[], areas: {key: string, label: string, roles: {label: string, roleId: string}[]}[], ironMicRoleId?: string, helpRoleId?: string, expireMinutes?: number, stateFile: string }} config
   */
  constructor(client, config) {
    this.client = client;
    this.config = config;
    // grants: "userId:roleId" -> { userId, roleId, duration, expiresAt|null }
    // alerts: messageId -> the request alert's record (see requestAlert), while it can still be claimed or cancelled
    this.state = { panelChannelId: null, panels: [], grants: {}, alerts: {}, help: {}, signoffs: {}, bookingEnds: {}, asks: {} };
    this.alertRoles = alertRolesByCode(config.areas);
    this.roleLabels = new Map(config.areas.flatMap((a) => a.roles.map((r) => [r.roleId, r.label])));
  }

  load() {
    try {
      const { panelChannelId, panels, grants, alerts, help, signoffs, bookingEnds, asks } = JSON.parse(fs.readFileSync(this.config.stateFile, 'utf8'));
      this.state = { panelChannelId, panels: panels ?? [], grants: grants ?? {}, alerts: alerts ?? {}, help: help ?? {}, signoffs: signoffs ?? {}, bookingEnds: bookingEnds ?? {}, asks: asks ?? {} };
    } catch {
      // First run.
    }
  }

  save() {
    try {
      saveStateFile(this.config.stateFile, JSON.stringify(this.state, null, 2));
    } catch (err) {
      console.error(`Could not save ${path.basename(this.config.stateFile)}:`, err.message);
    }
  }

  async start() {
    this.load();
    this.channel = await this.client.channels.fetch(this.config.panelChannelId);
    if (!this.channel?.isTextBased() || !this.channel.guild) throw new Error(`Panel channel ${this.config.panelChannelId} is not a server text channel`);
    this.alertChannel =
      this.config.alertChannelId === this.config.panelChannelId ? this.channel : await this.client.channels.fetch(this.config.alertChannelId);

    await this.postPanels();
    this.client.on(Events.InteractionCreate, (interaction) =>
      this.handle(interaction).catch((err) => this.fail(interaction, err)),
    );
    await this.sweep();
    setInterval(() => this.sweep(), SWEEP_MS);
    const { positions, areas, ironMicRoleId, helpRoleId } = this.config;
    const shown = [
      ironMicRoleId ? 'Iron Mic' : null,
      helpRoleId ? 'Busy frequency' : null,
      areas.length ? `Relief/Staffing requests (${areas.map((a) => `${a.label}: ${a.roles.map((r) => r.label).join(', ')}`).join('; ')})` : null,
      positions.length ? `Relief (${positions.map((p) => p.label).join(', ')})` : null,
    ].filter(Boolean);
    console.log(`Notification panels ready in #${this.channel.name}: ${shown.join(' | ') || 'none'}.`);
    if (!areas.length) console.log('No Relief/Staffing request panel: CAB_ROLES, TRACON_ROLES and ENROUTE_ROLES are all unset.');
  }

  /** Top to bottom. Relief goes last, since the mobile app opens a channel at its newest message. */
  panels() {
    const { positions, areas, ironMicRoleId, helpRoleId } = this.config;
    const list = [];
    if (ironMicRoleId) list.push(ironMicPanel());
    if (helpRoleId) list.push(helpAlertPanel());
    if (areas.length) list.push(requestPanel());
    if (positions.length || this.alertRoles.size) list.push(this.reliefPanel());
    return list;
  }

  reliefPanel() {
    return reliefPanel(this.config.positions, { optIn: this.alertRoles.size > 0 });
  }

  /** Edit the panels in place; if any is missing (or the layout changed shape), repost all of them in order. */
  async postPanels() {
    const wanted = this.panels();
    const ids = this.state.panelChannelId === this.channel.id ? this.state.panels : [];
    const found = [];
    for (const id of ids) {
      const msg = await this.channel.messages.fetch(id).catch((err) => {
        if (err.code !== 10008) console.error(`Could not fetch panel ${id}:`, err.message); // 10008 = deleted
        return null;
      });
      if (msg) found.push(msg);
    }

    if (found.length === wanted.length && found.length === ids.length) {
      for (let i = 0; i < wanted.length; i++) await found[i].edit({ components: [wanted[i]] });
    } else {
      for (const msg of found) await msg.delete().catch(() => {});
      const posted = [];
      for (const panel of wanted) {
        posted.push(await this.channel.send({ components: [panel], flags: MessageFlags.IsComponentsV2 }));
      }
      this.state.panels = posted.map((m) => m.id);
    }
    this.state.panelChannelId = this.channel.id;
    this.save();
    await this.removeStrayPanels();
  }

  /** Delete panels the bot posted but no longer tracks (lost notify.json, or a second copy of the bot). */
  async removeStrayPanels() {
    const recent = await this.channel.messages.fetch({ limit: 50 }).catch((err) => {
      console.error('Could not check for stray panels:', err.message);
      return new Map();
    });
    const keep = new Set(this.state.panels);
    let removed = 0;
    for (const msg of recent.values()) {
      if (msg.author.id !== this.client.user.id || keep.has(msg.id)) continue;
      if (!isPanelMessage(msg.components.map((c) => c.toJSON()))) continue;
      await msg.delete().then(() => removed++, (err) => console.error(`Could not delete stray panel ${msg.id}:`, err.message));
    }
    if (removed) console.log(`Removed ${removed} stray panel(s); another copy of the bot may be running.`);
  }

  position(roleId) {
    return this.config.positions.find((p) => p.roleId === roleId);
  }

  area(key) {
    return this.config.areas.find((a) => a.key === key);
  }

  async handle(interaction) {
    const id = interaction.customId;
    if (!id) return;
    const [scope, kind, ...rest] = id.split(':');
    if (scope === 'signoff' && !interaction.guildId) return this.answerBooking(interaction, kind);
    if (interaction.guildId !== this.channel.guild.id) return;

    if (scope === 'relief' && kind === 'role') return this.pickRelief(interaction, rest[0]);
    if (scope === 'relief' && kind === 'hours') return this.submitHours(interaction, rest[0]);
    if (scope === 'relief' && kind === 'optin') return this.optIn(interaction);
    if (scope === 'relief' && kind === 'choose') return this.chooseRelief(interaction);
    if (scope === 'relief' && kind === 'pick') return this.pickCertifications(interaction);
    if (scope === 'relief' && kind === 'temp') return this.openTemporary(interaction);
    if (scope === 'relief' && kind === 'allhours') return this.optInTemporary(interaction);
    if (scope === 'ironmic') return this.toggleIronMic(interaction);
    if (scope === 'helpalert') return this.toggleHelpAlert(interaction);
    if (scope === 'alert' && kind === 'claim') return this.claimAlert(interaction);
    if (scope === 'alert' && kind === 'cancel') return this.cancelAlert(interaction);

    if (scope === 'request' && (kind === 'break' || kind === 'staffing')) return this.openRequest(interaction, kind);
    if (scope === 'request' && kind === 'modal') return this.submitRequest(interaction, rest[0], rest[1] === 's');
  }

  online() {
    return this.config.facilities?.() ?? this.facilities ?? [];
  }

  async session(userId) {
    if (!this.config.cidOf) return null;
    const cid = await this.config.cidOf(userId).catch(() => null);
    return sessionFor(cid, this.online());
  }

  async openRequest(interaction, type) {
    const session = await this.session(interaction.user.id);
    if (!session && this.config.cidOf) {
      const what = type === 'break' ? 'there is nothing to request relief for' : "you can't request staffing";
      return this.reply(interaction, `You don't appear to be online on a position, so ${what}. If you are online, email the tech team at web@flyindycenter.com.`);
    }
    const index = this.config.positionIndex?.() ?? null;
    const options = type === 'staffing' && session ? staffingOptionsFor(index, session, this.online()) : [];
    return interaction.showModal(requestModal(type, { session, options }));
  }

  /**
   * Redraw the panel the interaction came from. A menu keeps showing what was picked until the
   * message is redrawn, and picking the same option again doesn't fire, so this clears it.
   */
  resetPanel(interaction, panel) {
    return interaction.update({ components: [panel] });
  }

  /** A pick in a relief position's menu. Temporary asks how long first; the rest apply straight away. */
  async pickRelief(interaction, roleId) {
    const position = this.position(roleId);
    if (!position) return this.reply(interaction, 'That position is no longer set up.');
    const choice = interaction.values[0];
    // Showing the form has to be the first response, so the menu is reset when the form is sent.
    if (choice === 'temp') return interaction.showModal(hoursModal(position));
    await this.resetPanel(interaction, this.reliefPanel());
    return this.applyRelief(interaction, position, choice);
  }

  async submitHours(interaction, roleId) {
    const position = this.position(roleId);
    if (!position) return this.reply(interaction, 'That position is no longer set up.');
    if (interaction.isFromMessage()) await this.resetPanel(interaction, this.reliefPanel());
    const hours = parseHours(interaction.fields.getTextInputValue('hours'));
    if (!hours) return this.reply(interaction, `Enter a whole number of hours from ${MIN_HOURS} to ${MAX_HOURS}.`);
    return this.applyRelief(interaction, position, 'temp', hours);
  }

  /**
   * @param {'temp'|'perm'|'off'} choice
   * @param {number} [hours] for Temporary
   */
  async applyRelief(interaction, position, choice, hours) {
    const { roleId } = position;
    const member = interaction.member;
    const key = `${member.id}:${roleId}`;
    const hasRole = member.roles.cache.has(roleId);
    const action = reliefAction(hasRole, this.state.grants[key], choice);

    if (action === 'none') return this.reply(interaction, `You weren't getting **${position.label}** notifications.`);
    if (action === 'remove') {
      await member.roles.remove(roleId, 'Relief notifications: opted out');
      delete this.state.grants[key];
      this.save();
      return this.reply(interaction, `🔕 You'll no longer get **${position.label}** notifications.`);
    }

    if (!hasRole) await member.roles.add(roleId, `Relief notifications: ${choice === 'temp' ? `${hours}h` : 'permanent'}`);
    const expiresAt = choice === 'temp' ? Date.now() + hours * HOUR : null;
    this.state.grants[key] = { userId: member.id, roleId, duration: choice, hours: hours ?? null, expiresAt };
    this.save();

    const until = expiresAt
      ? `until <t:${unix(expiresAt)}:t> (<t:${unix(expiresAt)}:R>)`
      : `permanently. Pick Opt out on **${position.label}** to stop`;
    const verb = action === 'change' ? 'now get' : 'get';
    return this.reply(interaction, `🔔 You'll ${verb} **${position.label}** notifications ${until}.`);
  }

  certifications(member) {
    const roles = member.roles.cache;
    return { codes: heldCodes(this.held(member), this.alertRoles), roleIds: [...roles.keys()] };
  }

  held(member) {
    return certificationsOf(member.roles.cache.values(), this.config.certRoles);
  }

  permanent(member, roleId) {
    return member.roles.cache.has(roleId) && this.state.grants[`${member.id}:${roleId}`]?.duration !== 'temp';
  }

  async optIn(interaction) {
    const member = interaction.member;
    const { codes, roleIds: held } = this.certifications(member);
    const { action, roleIds } = optInAction(codes, held, this.alertRoles);
    if (action === 'none') return this.reply(interaction, "I couldn't find a certification role on you. Ask staff if that's wrong.");
    const names = codes.map((code) => `**${code}**`).join(', ');
    const all = codes.map((code) => this.alertRoles.get(code));
    const timed = all.some((roleId) => !this.permanent(member, roleId));

    if (action === 'remove' && !timed) {
      await member.roles.remove(roleIds, 'Relief notifications: opted out');
      for (const roleId of roleIds) delete this.state.grants[`${member.id}:${roleId}`];
      this.save();
      return this.reply(interaction, `🔕 You'll no longer get ${names} notifications.`);
    }

    if (action === 'add') await member.roles.add(roleIds, 'Relief notifications: opted in for certifications');
    for (const roleId of all) {
      this.state.grants[`${member.id}:${roleId}`] = { userId: member.id, roleId, duration: 'perm', hours: null, expiresAt: null };
    }
    this.save();
    return this.reply(interaction, `🔔 You'll get ${names} notifications until you turn them off. Press **All on / off** again to stop.`);
  }

  async chooseRelief(interaction) {
    const { codes, roleIds: held } = this.certifications(interaction.member);
    if (!codes.length) return this.reply(interaction, "I couldn't find a certification role on you. Ask staff if that's wrong.");
    const chosen = codes.filter((code) => held.includes(this.alertRoles.get(code)));
    return interaction.showModal(choiceModal(codes, chosen));
  }

  async pickCertifications(interaction) {
    if (!interaction.isModalSubmit()) return this.reply(interaction, 'That menu is out of date. Press **Choose positions** on the panel.');
    const member = interaction.member;
    const { codes, roleIds: held } = this.certifications(member);
    let picked = null;
    try {
      picked = interaction.fields.getStringSelectValues('codes');
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Could not read the Choose positions form:`, err.message);
    }
    if (!Array.isArray(picked)) return this.reply(interaction, "I couldn't read your choices, so nothing was changed. Try again in a moment.");
    const wanted = codes.filter((code) => picked.includes(code));
    const add = wanted.map((code) => this.alertRoles.get(code)).filter((roleId) => !held.includes(roleId));
    const remove = codes.filter((code) => !wanted.includes(code)).map((code) => this.alertRoles.get(code)).filter((roleId) => held.includes(roleId));
    if (add.length) await member.roles.add(add, 'Relief notifications: chosen');
    if (remove.length) await member.roles.remove(remove, 'Relief notifications: chosen');
    for (const roleId of remove) delete this.state.grants[`${member.id}:${roleId}`];
    for (const roleId of add) {
      this.state.grants[`${member.id}:${roleId}`] = { userId: member.id, roleId, duration: 'perm', hours: null, expiresAt: null };
    }
    this.save();
    const names = wanted.map((code) => `**${code}**`).join(', ');
    return this.reply(interaction, wanted.length ? `🔔 You'll get ${names} notifications.` : "🔕 You'll no longer get relief notifications.");
  }

  async openTemporary(interaction) {
    const member = interaction.member;
    const { codes } = this.certifications(member);
    if (!codes.length) return this.reply(interaction, "I couldn't find a certification role on you. Ask staff if that's wrong.");
    return interaction.showModal(allHoursModal(codes, codes.filter((code) => !this.permanent(member, this.alertRoles.get(code)))));
  }

  async optInTemporary(interaction) {
    const hours = parseHours(interaction.fields.getTextInputValue('hours'));
    if (!hours) return this.reply(interaction, `Enter a whole number of hours from ${MIN_HOURS} to ${MAX_HOURS}.`);
    const member = interaction.member;
    const { codes: certified, roleIds: held } = this.certifications(member);
    const picked = interaction.fields.getStringSelectValues('codes');
    const codes = certified.filter((code) => picked.includes(code));
    if (!codes.length) return this.reply(interaction, "I couldn't find a certification role on you. Ask staff if that's wrong.");

    const wanted = codes.map((code) => this.alertRoles.get(code));
    const missing = wanted.filter((roleId) => !held.includes(roleId));
    if (missing.length) await member.roles.add(missing, `Relief notifications: ${hours}h`);
    const expiresAt = Date.now() + hours * HOUR;
    for (const roleId of wanted) {
      this.state.grants[`${member.id}:${roleId}`] = { userId: member.id, roleId, duration: 'temp', hours, expiresAt };
    }
    this.save();
    const names = codes.map((code) => `**${code}**`).join(', ');
    return this.reply(interaction, `🔔 You'll get ${names} notifications until <t:${unix(expiresAt)}:t> (<t:${unix(expiresAt)}:R>).`);
  }

  async toggleIronMic(interaction) {
    const roleId = this.config.ironMicRoleId;
    if (!roleId) return this.reply(interaction, 'Iron Mic notifications are not set up.');
    const member = interaction.member;
    if (member.roles.cache.has(roleId)) {
      await member.roles.remove(roleId, 'Iron Mic notifications: opted out');
      return this.reply(interaction, "🔕 You'll no longer get Iron Mic notifications.");
    }
    await member.roles.add(roleId, 'Iron Mic notifications: opted in');
    return this.reply(interaction, "🎙️ You'll get Iron Mic notifications. Press the button again to opt out.");
  }

  async toggleHelpAlert(interaction) {
    const roleId = this.config.helpRoleId;
    if (!roleId) return this.reply(interaction, 'Busy frequency alerts are not set up.');
    const member = interaction.member;
    if (member.roles.cache.has(roleId)) {
      await member.roles.remove(roleId, 'Busy frequency alerts: opted out');
      return this.reply(interaction, "🔕 You'll no longer get busy frequency alerts.");
    }
    await member.roles.add(roleId, 'Busy frequency alerts: opted in');
    return this.reply(interaction, "✈️ You'll get busy frequency alerts. Press the button again to opt out.");
  }

  /**
   * Posts a "may need help" alert for each position that just crossed its threshold. Called after every
   * feed refresh; `help` (cooldown memory) lives in notify.json so a restart doesn't repeat alerts.
   * @param {(memory: object) => {fire: object[], changed: boolean}} evaluate
   */
  async helpCheck(evaluate) {
    if (!this.alertChannel) return; // panels haven't started yet
    const { fire, changed } = evaluate(this.state.help);
    for (const p of fire) {
      await this.alertChannel.send(helpAlertEmbed(p, this.config.helpRoleId)).catch((err) => {
        console.error(`[${new Date().toISOString()}] Could not post busy frequency alert for ${p.callsign}:`, err.message);
      });
    }
    if (changed) this.save();
  }

  rolesForPosition({ callsign, positionId }) {
    const position = resolvePosition(this.config.positionIndex?.() ?? null, callsign, positionId);
    return alertRolesFor(position?.requiredCredentials, this.alertRoles);
  }

  requiresFor({ callsign, positionId }) {
    const position = resolvePosition(this.config.positionIndex?.() ?? null, callsign, positionId);
    return position?.requiredCredentials?.length ? position.requiredCredentials : null;
  }

  fallbackRoles(callsign) {
    const area = this.area(areaKeyFor(callsign));
    return area ? area.roles.map((r) => r.roleId) : null;
  }

  labelsFor({ callsign, positionId, defaultCallsign }) {
    const index = this.config.positionIndex?.() ?? null;
    return positionLabels(resolvePosition(index, callsign, positionId) ?? resolvePosition(index, defaultCallsign));
  }

  async postSignoff(leaving, now = Date.now()) {
    const open = Object.values(this.state.alerts).find(
      (a) => (a.type === 'break' || a.type === 'signoff') && a.fields.position.trim().toUpperCase() === leaving.callsign.toUpperCase(),
    );
    if (open?.type === 'break' && leaving.source === 'info' && leaving.key) open.heldSignoff = leaving.key;
    const roleIds = open ? null : this.rolesForPosition({ callsign: leaving.callsign, positionId: leaving.positionId }) ?? this.rolesForPosition({ callsign: leaving.defaultCallsign });
    if (!roleIds) return 'skipped';
    const alert = {
      channelId: this.alertChannel.id,
      type: 'signoff',
      source: leaving.source ?? 'booking',
      userId: leaving.userId ?? (await this.config.discordIdOf?.(leaving.cid).catch(() => null)) ?? null,
      cid: leaving.cid ?? null,
      requires: this.requiresFor(leaving) ?? this.requiresFor({ callsign: leaving.defaultCallsign }),
      fields: { position: leaving.callsign, ...this.labelsFor(leaving), controller: leaving.controller, stay: zuluNow(leaving.at) },
      roleIds,
      createdAt: now,
      expiresAt: leaving.at,
      status: 'open',
      claimedBy: null,
    };
    try {
      const msg = await this.alertChannel.send(requestAlert(alert));
      this.state.alerts[msg.id] = alert;
      return 'posted';
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Could not post the relief notice for ${leaving.callsign}:`, err.message);
      return typeof err.code === 'number' ? 'skipped' : 'failed';
    }
  }

  leaving(c) {
    return {
      cid: String(c.cid),
      callsign: c.callsign,
      positionId: c.positionId ?? null,
      defaultCallsign: c.defaultCallsign ?? null,
      name: c.shortName ?? null,
      key: signoffKey(c),
      source: c.relief.source,
      controller: this.config.showNames === false ? String(c.cid) : c.name || String(c.cid),
      at: +c.relief.at,
    };
  }

  async askBooking(leaving) {
    const userId = await this.config.discordIdOf?.(leaving.cid).catch(() => null);
    if (!userId) return 'skipped';
    try {
      const user = await this.client.users.fetch(userId);
      const msg = await user.send(bookingAsk(leaving.name ?? leaving.callsign, leaving.at));
      this.state.asks[msg.id] = { ...leaving, userId };
      return 'asked';
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Could not ask ${leaving.cid} about ${leaving.callsign}:`, err.message);
      return typeof err.code === 'number' ? 'skipped' : 'failed';
    }
  }

  async answerBooking(interaction, kind) {
    await interaction.deferUpdate();
    const done = (content) => interaction.editReply({ content, components: [] });
    const ask = this.state.asks[interaction.message.id];
    if (!ask) return done('This question has expired.');
    delete this.state.asks[interaction.message.id];
    this.save();
    const position = `**${ask.name ?? ask.callsign}**`;
    if (kind !== 'off') return done(`👍 Staying on ${position}. No relief notice sent.`);
    if (ask.at <= Date.now()) return done(`Your booking on ${position} has already ended, so no relief notice was sent.`);
    const result = await this.postSignoff(ask);
    this.save();
    if (result === 'posted') return done(`📣 Relief notice for ${position} posted in <#${this.alertChannel.id}>.`);
    if (result === 'failed') return done(`I couldn't post the relief notice for ${position}. Use **Request relief** in <#${this.channel.id}>.`);
    return done(`No relief notice was sent for ${position}: a request is already open for it, or nobody is set up to be notified.`);
  }

  async editAlert(messageId, alert, shown = alert) {
    try {
      const channel = await this.client.channels.fetch(alert.channelId);
      const msg = await channel.messages.fetch(messageId);
      await msg.edit(requestAlert(shown));
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Could not update alert ${messageId}:`, err.message);
    }
  }

  async followSignoffs(facilities, now) {
    let changed = false;
    for (const [messageId, alert] of Object.entries(this.state.alerts)) {
      if (alert.type !== 'signoff' || alert.source !== 'info') continue;
      const c = sessionFor(alert.cid, facilities);
      if (!c || c.callsign !== alert.fields.position) continue;
      const at = c.relief?.source === 'info' && c.relief.at ? +c.relief.at : null;
      if (at === alert.expiresAt || alert.expiresAt - now <= MINUTE) continue;
      changed = true;
      if (at && at > now) {
        Object.assign(alert, { expiresAt: at, fields: { ...alert.fields, stay: zuluNow(at) } });
        await this.editAlert(messageId, alert);
        continue;
      }
      delete this.state.alerts[messageId];
      delete this.state.signoffs[signoffKey(c)];
      await this.editAlert(messageId, alert, { ...alert, status: 'cancelled' });
      if (alert.claimedBy) await this.dm(alert.claimedBy, `**${alert.fields.name ?? alert.fields.position}** no longer needs relief: the controller is staying on.`);
    }
    return changed;
  }

  reliefCheck(facilities, bookings = [], now = Date.now()) {
    this.facilities = facilities;
    if (!this.alertChannel || !this.alertRoles.size || this.checking) return Promise.resolve();
    this.checking = true;
    return this.checkRelief(facilities, bookings, now).finally(() => {
      this.checking = false;
    });
  }

  async checkRelief(facilities, bookings, now) {
    let changed = false;
    for (const [messageId, ask] of Object.entries(this.state.asks)) {
      if (ask.at + HOUR > now) continue;
      delete this.state.asks[messageId];
      changed = true;
    }
    if (await this.followSignoffs(facilities, now)) changed = true;

    const announced = signoffsDue(facilities, this.state.signoffs, now);
    for (const c of announced.due) {
      const result = bookedAfter(bookings, c, +c.relief.at) ? 'skipped' : await this.postSignoff(this.leaving(c), now);
      if (result !== 'failed') signoffDone(this.state.signoffs, c);
    }
    const booked = signoffsDue(facilities, this.state.bookingEnds, now, 'booking');
    for (const c of booked.due) {
      const result = await this.bookingEnding(c, bookings, now);
      if (result !== 'failed') signoffDone(this.state.bookingEnds, c);
    }
    if (changed || announced.changed || booked.changed || announced.due.length || booked.due.length) this.save();
  }

  bookingEnding(c, bookings, now) {
    const at = +c.relief.at;
    if (bookedAfter(bookings, c, at)) return 'skipped';
    const said = c.announcedEnd ? +c.announcedEnd : null;
    if (said && said - at > HANDOVER_MS) return 'skipped';
    if (said && Math.abs(said - at) <= HANDOVER_MS) return this.postSignoff(this.leaving(c), now);
    return this.askBooking(this.leaving(c));
  }

  async submitRequest(interaction, type, fromSession = false) {
    const f = interaction.fields;
    const now = Date.now();
    // A break request stays open until the Zulu time the controller can stay on until.
    const stayUntil = type === 'break' ? parseZulu(f.getTextInputValue('stay'), now) : null;
    if (type === 'break' && !stayUntil) {
      return this.reply(interaction, `Enter the time in Zulu as four digits, like 0200. It is ${zuluNow(now)}Z now.`);
    }

    let position;
    let labels = null;
    let found = null;
    let requires = null;
    if (fromSession && type === 'break') {
      const session = await this.session(interaction.user.id);
      if (!session) return this.reply(interaction, "I can't see you online any more, so the request was not sent.");
      position = session.callsign;
      labels = this.labelsFor(session);
      found = this.rolesForPosition({ callsign: session.callsign, positionId: session.positionId }) ?? this.rolesForPosition({ callsign: session.defaultCallsign });
      requires = this.requiresFor(session) ?? this.requiresFor({ callsign: session.defaultCallsign });
    } else if (fromSession) {
      const picked = this.config.positionIndex?.()?.byId.get(f.getStringSelectValues('position')[0]);
      if (!picked) return this.reply(interaction, 'That position is no longer listed. Press Request staffing again.');
      position = picked.callsign;
      labels = positionLabels(picked);
      found = alertRolesFor(picked.requiredCredentials, this.alertRoles);
      requires = picked.requiredCredentials ?? null;
    } else {
      position = f.getTextInputValue('position').trim().toUpperCase();
      labels = this.labelsFor({ callsign: position });
      found = this.rolesForPosition({ callsign: position });
      requires = this.requiresFor({ callsign: position });
    }
    const fields = type === 'break' ? { position, ...labels, stay: f.getTextInputValue('stay') } : { position, ...labels, reason: f.getTextInputValue('reason') };
    const roleIds = found ?? this.fallbackRoles(position);
    if (!roleIds) return this.reply(interaction, `I couldn't find **${position}** in the position list. Check the callsign and try again.`);

    const { expireMinutes, noticeMinutes = 30 } = this.config;
    const pingAt = stayUntil && stayUntil - now > noticeMinutes * MINUTE ? stayUntil - noticeMinutes * MINUTE : null;
    const alert = {
      channelId: this.alertChannel.id,
      type,
      userId: interaction.user.id,
      requires,
      fields,
      roleIds,
      createdAt: now,
      expiresAt: stayUntil ?? (expireMinutes ? now + expireMinutes * MINUTE : null),
      status: 'open',
      claimedBy: null,
    };
    if (pingAt) alert.pingAt = pingAt;
    const msg = await this.alertChannel.send(requestAlert(alert));
    this.state.alerts[msg.id] = alert;
    this.save();
    const where = this.alertChannel.id === interaction.channelId ? '' : ` in <#${this.alertChannel.id}>`;
    const roles = roleIds.map((id) => `**${this.roleLabels.get(id) ?? 'the alert role'}**`).join(', ');
    if (pingAt) return this.reply(interaction, `✅ Posted${where} without a ping. ${roles} will be notified <t:${Math.floor(pingAt / 1000)}:R> (${noticeMinutes} minutes before you leave) if nobody has claimed it.`);
    return this.reply(interaction, `✅ Sent. Notified ${roles}${where}.`);
  }

  /**
   * The record for the alert a button was pressed on. If it's gone (cancelled or expired), the buttons are
   * taken off and the presser is told.
   */
  async alertFor(interaction) {
    const alert = this.state.alerts[interaction.message.id];
    if (alert) return alert;
    await interaction.update({ components: [] });
    await this.reply(interaction, 'This request is closed.');
    return null;
  }

  /** Claim an open alert, or unclaim one you claimed. Anyone qualified for the position but the requester can claim. */
  async claimAlert(interaction) {
    const alert = await this.alertFor(interaction);
    if (!alert) return;
    const userId = interaction.user.id;
    if (alert.userId === userId) return this.reply(interaction, "You can't claim your own request.");
    if (!alert.userId && alert.cid && alert.status !== 'claimed') {
      const cid = await this.config.cidOf?.(userId).catch(() => null);
      if (cid && String(cid) === String(alert.cid)) return this.reply(interaction, "You can't claim your own request.");
    }
    if (alert.status === 'claimed' && alert.claimedBy !== userId) return this.reply(interaction, `<@${alert.claimedBy}> already has this.`);

    const unclaim = alert.status === 'claimed';
    if (!unclaim && !this.qualified(interaction.member, alert)) {
      return this.reply(interaction, `To claim **${alert.fields.name ?? alert.fields.position}** you need ${this.needs(alert)}.`);
    }
    if (unclaim) Object.assign(alert, { status: 'open', claimedBy: null });
    else Object.assign(alert, { status: 'claimed', claimedBy: userId });
    this.save();
    await interaction.update(requestAlert(alert));
    await this.tellClaim(alert, userId, unclaim);
  }

  qualified(member, alert) {
    const names = this.held(member);
    if (alert.requires?.length) return meetsRequirements(names, alert.requires);
    const codes = alert.roleIds.map((id) => this.roleLabels.get(id)).filter(Boolean);
    return !codes.length || codes.some((code) => meetsRequirements(names, [{ anyOf: [code] }]));
  }

  needs(alert) {
    if (alert.requires?.length) return requirementsText(alert.requires);
    return alert.roleIds.map((id) => this.roleLabels.get(id)).filter(Boolean).map((code) => `**${code}**`).join(' or ');
  }

  async tellClaim(alert, claimerId, unclaimed) {
    const requesterId = alert.userId ?? (alert.cid ? await this.config.discordIdOf?.(alert.cid).catch(() => null) : null) ?? null;
    const messages = claimMessages(alert, claimerId, requesterId === claimerId ? null : requesterId, unclaimed);
    if (requesterId && requesterId !== claimerId) await this.dm(requesterId, messages.requester);
    if (messages.claimer) await this.dm(claimerId, messages.claimer);
  }

  async dm(userId, content) {
    try {
      const user = await this.client.users.fetch(userId);
      await user.send({ content, allowedMentions: { parse: [] } });
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Could not DM ${userId}:`, err.message);
    }
  }

  /** Cancel an alert. Only the requester can. */
  async cancelAlert(interaction) {
    const alert = await this.alertFor(interaction);
    if (!alert) return;
    if (alert.userId !== interaction.user.id) return this.reply(interaction, alert.userId ? `Only <@${alert.userId}> can cancel this.` : 'Only the controller can cancel this.');
    delete this.state.alerts[interaction.message.id];
    if (alert.heldSignoff) delete this.state.signoffs[alert.heldSignoff];
    this.save();
    return interaction.update(requestAlert({ ...alert, status: 'cancelled' }));
  }

  async sweep() {
    await this.sweepGrants();
    await this.sweepPings();
    await this.sweepAlerts();
  }

  async sweepPings(now = Date.now()) {
    let changed = false;
    for (const [messageId, alert] of Object.entries(this.state.alerts)) {
      if (!alert.pingAt || alert.pingAt > now || alert.status !== 'open') continue;
      try {
        const channel = await this.client.channels.fetch(alert.channelId);
        await channel.send(reliefPing(alert, messageId));
      } catch (err) {
        console.error(`[${new Date().toISOString()}] Could not send the relief ping for ${alert.fields.position}:`, err.message);
        if (typeof err.code !== 'number') continue;
      }
      delete alert.pingAt;
      changed = true;
      await this.editAlert(messageId, alert);
    }
    if (changed) this.save();
  }

  /** Close alerts whose time is up: an open one shows Expired, a claimed one stays claimed without buttons. */
  async sweepAlerts() {
    const expired = expiredGrants(this.state.alerts, Date.now());
    if (!expired.length) return;
    for (const [messageId, alert] of expired) {
      try {
        const channel = await this.client.channels.fetch(alert.channelId);
        const msg = await channel.messages.fetch(messageId);
        const status = alertStatus(alert, Date.now());
        await msg.edit(requestAlert({ ...alert, status }, { final: true }));
      } catch (err) {
        // 10003 = Unknown Channel, 10008 = Unknown Message (deleted); anything else, try again next sweep.
        if (err.code !== 10003 && err.code !== 10008) {
          console.error(`[${new Date().toISOString()}] Could not close alert ${messageId}:`, err.message);
          continue;
        }
      }
      delete this.state.alerts[messageId];
    }
    this.save();
  }

  /** Take expired relief roles back off. */
  async sweepGrants() {
    const expired = expiredGrants(this.state.grants, Date.now());
    if (!expired.length) return;
    const guild = this.channel.guild;
    for (const [key, g] of expired) {
      try {
        const member = await guild.members.fetch(g.userId);
        await member.roles.remove(g.roleId, 'Relief notifications: time is up');
      } catch (err) {
        // 10007 = Unknown Member (left the server); anything else, try again next sweep.
        if (err.code !== 10007) {
          console.error(`[${new Date().toISOString()}] Could not remove role ${g.roleId} from ${g.userId}:`, err.message);
          continue;
        }
      }
      delete this.state.grants[key];
    }
    this.save();
  }

  /** A reply only the user sees; a follow-up if the panel was already redrawn. */
  reply(interaction, content) {
    const message = { content, flags: MessageFlags.Ephemeral };
    return interaction.replied || interaction.deferred ? interaction.followUp(message) : interaction.reply(message);
  }

  async fail(interaction, err) {
    console.error(`[${new Date().toISOString()}] Interaction ${interaction.customId} failed:`, err.message);
    // 50013 = Missing Permissions: usually the bot's role sits below the role it's handing out.
    const content =
      err.code === 50013
        ? "I don't have permission to do that. Staff: give me Manage Roles and move my role above the notification roles."
        : 'Something went wrong. Try again in a moment.';
    await this.reply(interaction, content).catch(() => {});
  }
}

module.exports = { Notifications, parseRoles, parseAreas, reliefAction, expiredGrants, isPanelMessage };
