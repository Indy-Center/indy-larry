const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { formatFrequency } = require('./feed');
const { CREDENTIAL_NAMES } = require('./credentials');

// How long a Temporary relief notification role can last, in whole hours.
const MIN_HOURS = 1;
const MAX_HOURS = 24;

const RELIEF_OPTIONS = [
  { value: 'temp', label: 'Temporary', description: `${MIN_HOURS} to ${MAX_HOURS} hours; you'll be asked how long` },
  { value: 'perm', label: 'Permanent', description: 'Until you opt out' },
  { value: 'off', label: 'Opt out' },
];

const text = (content) => new TextDisplayBuilder().setContent(content);

/** One drop-down per item, each in its own row, with the item's name as the placeholder. */
function menus(items, prefix, idOf, options) {
  return items.map((item) =>
    new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId(`${prefix}:${idOf(item)}`).setPlaceholder(item.label).addOptions(options),
    ),
  );
}

function reliefPanel(positions, { optIn = false } = {}) {
  const panel = new ContainerBuilder().setAccentColor(0x3498db).addTextDisplayComponents(text('## Controller Relief Notification'));
  if (optIn) {
    panel
      .addTextDisplayComponents(
        text('Get notified when controllers request relief or additional staffing.'),
        text('**All on / off** turns on every position you are certified for, and off again on a second press.\n**Choose positions** lets you pick only some of them.'),
        text(`-# Temporary lets you pick too, for ${MIN_HOURS}–${MAX_HOURS} hours.`),
      )
      .addActionRowComponents(
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('relief:optin').setLabel('All on / off').setEmoji('🔔').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId('relief:choose').setLabel('Choose positions').setEmoji('☑️').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('relief:temp').setLabel('Temporary').setEmoji('⏱️').setStyle(ButtonStyle.Secondary),
        ),
      );
  }
  if (positions.length) {
    panel
      .addTextDisplayComponents(
        text(optIn ? 'Or use the menus below to pick single positions.' : 'Use the menus below to opt in to receiving notifications when controllers request a break or additional staffing for specific positions.'),
        text(`-# Pick Temporary (${MIN_HOURS}–${MAX_HOURS} hours) or Permanent for each position. Picking Temporary again sets a new time; Opt out stops.`),
      )
      .addActionRowComponents(...menus(positions, 'relief:role', (p) => p.roleId, RELIEF_OPTIONS));
  }
  return panel;
}

const hoursInput = () =>
  new LabelBuilder()
    .setLabel(`How many hours? (${MIN_HOURS}–${MAX_HOURS})`)
    .setTextInputComponent(
      new TextInputBuilder().setCustomId('hours').setStyle(TextInputStyle.Short).setPlaceholder('e.g. 4').setMinLength(1).setMaxLength(2),
    );

/** Asks how many hours a Temporary relief role should last. */
function hoursModal(position) {
  return new ModalBuilder()
    .setCustomId(`relief:hours:${position.roleId}`)
    .setTitle(`Temporary · ${position.label}`.slice(0, 45))
    .addLabelComponents(hoursInput());
}

function certificationOptions(codes, chosen) {
  const picked = new Set(chosen);
  return codes.map((code) => ({ label: code, value: code, description: CREDENTIAL_NAMES[code], default: picked.has(code) }));
}

function choiceModal(codes, chosen) {
  return new ModalBuilder()
    .setCustomId('relief:pick')
    .setTitle('Choose positions')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Notify me for these certifications')
        .setDescription('Untick them all to stop every notification.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('codes')
            .setPlaceholder('None')
            .setRequired(false)
            .setMinValues(0)
            .setMaxValues(codes.length)
            .addOptions(certificationOptions(codes, chosen)),
        ),
    );
}

function bookingAsk(position, at) {
  const seconds = Math.floor(at / 1000);
  return {
    content: `Your booking on **${position}** ends at **${zuluNow(at)}Z** (<t:${seconds}:t>, <t:${seconds}:R>). Are you staying on after that, or heading off?`,
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('signoff:stay').setLabel('Staying on').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('signoff:off').setLabel('Heading off').setStyle(ButtonStyle.Primary),
      ),
    ],
  };
}

function claimMessages(alert, claimerId, requesterId, unclaimed = false) {
  const position = `**${positionName(alert.fields)}**`;
  const seconds = alert.expiresAt ? Math.floor(alert.expiresAt / 1000) : null;
  const zulu = /^\d{4}$/.test(alert.fields.stay ?? '') ? ` for **${alert.fields.stay}Z**` : '';
  const time = zulu && seconds ? `${zulu} (<t:${seconds}:t>, <t:${seconds}:R>)` : zulu;
  const staffing = alert.type === 'staffing';
  const theirs = staffing ? `staffing request for ${position}` : `position ${position}${time}`;
  const from = requesterId ? ` from <@${requesterId}>` : alert.fields.controller ? ` from ${alert.fields.controller}` : '';
  return {
    requester: unclaimed ? `<@${claimerId}> is no longer taking your ${theirs}. It is open again.` : `<@${claimerId}> claimed your ${theirs}.`,
    claimer: unclaimed ? null : `You claimed ${staffing ? `the staffing request for ${position}` : `${position}${time}`}${from}.`,
  };
}

function allHoursModal(codes = [], chosen = codes) {
  const modal = new ModalBuilder().setCustomId('relief:allhours').setTitle('Temporary notifications').addLabelComponents(hoursInput());
  if (!codes.length) return modal;
  return modal.addLabelComponents(
    new LabelBuilder()
      .setLabel('Notify me for these certifications')
      .setDescription('Ticking one you already have permanently makes it temporary.')
      .setStringSelectMenuComponent(
        new StringSelectMenuBuilder()
          .setCustomId('codes')
          .setPlaceholder('Pick notifications')
          .setMinValues(1)
          .setMaxValues(codes.length)
          .addOptions(certificationOptions(codes, chosen)),
      ),
  );
}

/** "4" -> 4; anything that isn't a whole number from MIN_HOURS to MAX_HOURS -> null. */
function parseHours(value) {
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const hours = Number(text);
  return hours >= MIN_HOURS && hours <= MAX_HOURS ? hours : null;
}

function requestPanel() {
  return new ContainerBuilder()
    .setAccentColor(0xe67e22)
    .addTextDisplayComponents(
      text('## Controller Relief/Staffing Requests'),
      text('Press **Request relief** to ask for someone to take over your position, or **Request staffing** to ask for another position to open.'),
      text('-# The position decides who is notified. If you are online, Larry fills in your position for you.'),
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('request:break').setLabel('Request relief').setEmoji('🙋').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('request:staffing').setLabel('Request staffing').setEmoji('📣').setStyle(ButtonStyle.Secondary),
      ),
    );
}

function ironMicPanel() {
  return new ContainerBuilder()
    .setAccentColor(0x9b59b6)
    .addTextDisplayComponents(
      text('## Iron Mic Notification Preference'),
      text('Use the button below to opt in/out receiving notifications for Iron Mic'),
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ironmic:toggle').setLabel('Iron Mic').setEmoji('🎙️').setStyle(ButtonStyle.Primary),
      ),
    );
}

function helpAlertPanel() {
  return new ContainerBuilder()
    .setAccentColor(0xe67e22)
    .addTextDisplayComponents(
      text('## Busy Frequency Alerts'),
      text('Use the button below to opt in/out of being pinged when a position has a lot of aircraft on its frequency'),
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('helpalert:toggle').setLabel('Busy frequency').setEmoji('✈️').setStyle(ButtonStyle.Primary),
      ),
    );
}

/** The automated "this position may need help" post. */
function helpAlertEmbed(p, roleId) {
  const freq = formatFrequency(p.displayFrequency ?? p.frequency);
  const name = p.radioName ?? p.callsign;
  return {
    content: roleId ? `<@&${roleId}>` : undefined,
    allowedMentions: { roles: roleId ? [roleId] : [] },
    embeds: [
      new EmbedBuilder()
        .setColor(0xe67e22)
        .setTitle(`✈️ ${name} may need help`)
        .setDescription(`**${p.count}** aircraft are tuned to **${name}**${freq ? ` (${freq})` : ''}.`),
    ],
  };
}

const shortInput = (id, placeholder, { required = true, max = 50, min = 0 } = {}) =>
  new TextInputBuilder().setCustomId(id).setStyle(TextInputStyle.Short).setPlaceholder(placeholder).setRequired(required).setMinLength(min).setMaxLength(max);

/** The clock in Zulu as "HHMM", e.g. "0245". */
function zuluNow(now = Date.now()) {
  const d = new Date(now);
  return `${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/**
 * "0200" -> the next time the Zulu clock reads 0200, as a timestamp (tomorrow if it has already passed).
 * Anything but exactly four digits from 0000 to 2359 -> null.
 */
function parseZulu(value, now = Date.now()) {
  const m = String(value).trim().match(/^([01]\d|2[0-3])([0-5]\d)$/);
  if (!m) return null;
  const at = new Date(now);
  at.setUTCHours(Number(m[1]), Number(m[2]), 0, 0);
  if (+at <= now) at.setUTCDate(at.getUTCDate() + 1);
  return +at;
}

/** The form a controller fills in after pressing a request button. */
function requestModal(type, { session = null, options = [] } = {}) {
  const fromSession = type === 'break' ? Boolean(session) : options.length > 0;
  const modal = new ModalBuilder().setCustomId(`request:modal:${type}${fromSession ? ':s' : ''}`);
  const stay = new LabelBuilder()
    .setLabel(`Stay on until (Zulu HHMM) · now ${zuluNow()}Z`)
    .setTextInputComponent(shortInput('stay', 'e.g. 0200', { min: 4, max: 4 }));
  const reason = new LabelBuilder()
    .setLabel('Brief reason')
    .setTextInputComponent(shortInput('reason', 'e.g. departure push, weather', { required: false, max: 100 }));

  if (type === 'break') {
    if (session) return modal.setTitle(`Relief request · ${session.shortName ?? session.callsign}`.slice(0, 45)).addLabelComponents(stay);
    return modal.setTitle('Relief request').addLabelComponents(
      new LabelBuilder().setLabel('Position you need relief from').setTextInputComponent(shortInput('position', 'e.g. IND_GND', { max: 20 })),
      stay,
    );
  }
  if (options.length) {
    return modal.setTitle('Staffing request').addLabelComponents(
      new LabelBuilder()
        .setLabel('Position requested')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('position')
            .setPlaceholder('Pick a position that is not open')
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(options.map((p) => ({ label: (p.shortName ? `${p.shortName} · ${p.callsign}` : p.callsign).slice(0, 100), value: p.id }))),
        ),
      reason,
    );
  }
  return modal.setTitle('Staffing request').addLabelComponents(
    new LabelBuilder().setLabel('Position requested').setTextInputComponent(shortInput('position', 'e.g. IND_TWR', { max: 20 })),
    reason,
  );
}

const positionName = (fields) => fields.name ?? fields.position;
const positionLine = (fields) => fields.line ?? (fields.name ? `${fields.name} · \`${fields.position}\`` : `\`${fields.position}\``);
const zuluTime = (stay, at) => (/^\d{4}$/.test(stay ?? '') ? `${stay}Z${at ? ` (<t:${Math.floor(at / 1000)}:t>)` : ''}` : stay);

const CLAIMED_COLOR = 0x2ecc71;
const CLOSED_COLOR = 0x95a5a6;

/**
 * What an alert shows right now: an open alert past its expiry time counts as expired.
 * @returns {'open'|'claimed'|'cancelled'|'expired'}
 */
function alertStatus(alert, now) {
  return alert.status === 'open' && alert.expiresAt != null && alert.expiresAt <= now ? 'expired' : alert.status;
}

/**
 * The alert posted for a submitted request, drawn from its stored record. The role mentions go in the
 * content so they ping; edits never ping again. Open and claimed alerts get Claim/Unclaim and Cancel
 * buttons unless `final` is set; cancelled and expired ones get none.
 * @param {{ type: string, userId: string, fields: object, roleIds: string[], createdAt: number,
 *   expiresAt: number|null, status: 'open'|'claimed'|'cancelled'|'expired', claimedBy: string|null }} alert
 */
function requestAlert(alert, { final = false } = {}) {
  const { type, userId, fields, status } = alert;
  const embed = new EmbedBuilder().setTimestamp(alert.createdAt);
  if (type === 'signoff') {
    embed
      .setColor(0xf1c40f)
      .setTitle(`Relief wanted · ${positionName(fields)}`)
      .addFields(
        { name: 'Controller', value: fields.controller, inline: true },
        { name: 'Position', value: positionLine(fields), inline: true },
        { name: 'Signing off at', value: zuluTime(fields.stay, alert.expiresAt), inline: true },
      );
  } else if (type === 'break') {
    embed
      .setColor(0xf1c40f)
      .setTitle(`Relief requested · ${positionName(fields)}`)
      .addFields(
        { name: 'Requested by', value: `<@${userId}>`, inline: true },
        { name: 'Relief needed on', value: positionLine(fields), inline: true },
        { name: 'Can stay on until', value: zuluTime(fields.stay, alert.expiresAt), inline: true },
      );
  } else {
    embed
      .setColor(0xe67e22)
      .setTitle(`Staffing requested · ${positionName(fields)}`)
      .addFields(
        { name: 'Requested by', value: `<@${userId}>`, inline: true },
        { name: 'Requested', value: positionLine(fields), inline: true },
      );
    if (fields.reason) embed.addFields({ name: 'Reason', value: fields.reason });
  }

  const title = embed.data.title;
  if (status === 'claimed') {
    embed.setColor(CLAIMED_COLOR).setTitle(`✅ Claimed · ${title}`).addFields({ name: 'Claimed by', value: `<@${alert.claimedBy}>` });
  } else if (status === 'cancelled' || status === 'expired') {
    embed.setColor(CLOSED_COLOR).setTitle(`${status === 'cancelled' ? 'Cancelled' : 'Expired'} · ${title}`);
  } else if (alert.expiresAt != null) {
    const expires = `-# Expires <t:${Math.floor(alert.expiresAt / 1000)}:R> if nobody claims it`;
    const ping = alert.pingAt && status === 'open' ? `\n-# ${alert.roleIds.map((id) => `<@&${id}>`).join(' ')} will be notified <t:${Math.floor(alert.pingAt / 1000)}:R> if it is still open` : '';
    embed.setDescription(expires + ping);
  }

  const live = !final && (status === 'open' || status === 'claimed');
  const claim = new ButtonBuilder()
    .setCustomId('alert:claim')
    .setLabel(status === 'claimed' ? 'Unclaim' : 'Claim')
    .setStyle(status === 'claimed' ? ButtonStyle.Secondary : ButtonStyle.Success);
  const buttons = userId ? [claim, new ButtonBuilder().setCustomId('alert:cancel').setLabel('Cancel').setStyle(ButtonStyle.Danger)] : [claim];
  const components = live ? [new ActionRowBuilder().addComponents(...buttons)] : [];
  const ids = alert.roleIds;
  if (alert.pingAt) return { content: '', embeds: [embed], components, allowedMentions: { roles: [] } };
  return { content: ids.map((id) => `<@&${id}>`).join(' '), embeds: [embed], components, allowedMentions: { roles: ids } };
}

function reliefPing(alert, messageId) {
  const ids = alert.roleIds;
  const until = alert.expiresAt ? ` until **${zuluNow(alert.expiresAt)}Z** (<t:${Math.floor(alert.expiresAt / 1000)}:R>)` : '';
  return {
    content: `${ids.map((id) => `<@&${id}>`).join(' ')} Relief is still needed on **${positionName(alert.fields)}**${until}.`,
    reply: { messageReference: messageId, failIfNotExists: false },
    allowedMentions: { roles: ids },
  };
}

module.exports = {
  MIN_HOURS,
  MAX_HOURS,
  reliefPanel,
  hoursModal,
  allHoursModal,
  bookingAsk,
  claimMessages,
  reliefPing,
  choiceModal,
  parseHours,
  parseZulu,
  zuluNow,
  requestPanel,
  ironMicPanel,
  helpAlertPanel,
  helpAlertEmbed,
  requestModal,
  requestAlert,
  alertStatus,
};
