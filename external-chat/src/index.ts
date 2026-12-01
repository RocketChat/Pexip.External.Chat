import { registerPlugin, ParticipantActivities } from '@pexip/plugin-api'
import type { ButtonRPCPayload, InfinityParticipant, ParticipantID, RoomID } from '@pexip/plugin-api'
import { version } from '../package.json'
import { translations } from './translations'

// The protocol belongs to the page that hosts the chat, not to Pexip, so the namespace is Rocket.Chat's: any
// provider plugin sending these actions gets the same behaviour out of its call window.
const NAMESPACE = 'rocketchat:videoconf';

// Announced in `ready`. The host renders a control only for a feature named here, so every name on this list is a
// promise that the matching handler below exists and does what the protocol says it does.
const FEATURES = [
  'chat',
  'participants',
  'roster',
  'self',
  'mute',
  'mute-video',
  'admit',
  'disconnect',
  'spotlight',
  'raise-hand',
  'set-role',
  'transfer',
  'dtmf',
  'mute-all-guests',
  'dial-out',
  'leave',
  'screen-share',
  'refresh-roster',
];

function fireParentMessage(action: string, data?: Record<string, unknown>): void {
  action = `${NAMESPACE}/${action}`;

  console.log(`plugin: external-chat sending message to parent: ${action}`, data);
  window.top?.postMessage({ action, ...data }, '*');
}

const t = translations[__PLUGIN_LANG__];

console.log(`plugin: external-chat loaded v${version} (${__PLUGIN_LANG__})`);

let isChatAtive = false;
let isBadgeVisible = false;
let areParticipantsActive = false;

const plugin = await registerPlugin({
  id: 'external-chat',
  version: 0,
});

const chatButtonConfig: ButtonRPCPayload['toolbar']['add'] = {
  position: 'toolbar',
  icon: 'IconChat',
  tooltip: t.chatTooltip,
};

const chatButton = await plugin.ui.addButton(chatButtonConfig);

function renderChatButton(): void {
  void chatButton.update({
    ...chatButtonConfig,
    isActive: isChatAtive,
    tooltip: isChatAtive ? t.closeChat : t.openChat,
    badge: {
      isVisible: isBadgeVisible,
    },
  });
}

function setChatActive(isActive: boolean): void {
  isChatAtive = isActive;
  renderChatButton();
}

function setBadgeVisible(isVisible: boolean): void {
  isBadgeVisible = isVisible;
  renderChatButton();
}

/**
 * The people in the call are listed by the host too, for the same reason the chat is: the host knows who these
 * participants are as Rocket.Chat users, while this page knows them only as names on a roster. So the meeting's
 * own participant panel is hidden in the branding manifest and this button stands in its place.
 */
const participantsButtonConfig: ButtonRPCPayload['toolbar']['add'] = {
  position: 'toolbar',
  icon: 'IconGroup',
  tooltip: t.participantsTooltip,
};

const participantsButton = await plugin.ui.addButton(participantsButtonConfig);

function renderParticipantsButton(): void {
  void participantsButton.update({
    ...participantsButtonConfig,
    isActive: areParticipantsActive,
    tooltip: areParticipantsActive ? t.closeParticipants : t.openParticipants,
  });
}

function setParticipantsActive(isActive: boolean): void {
  areParticipantsActive = isActive;
  renderParticipantsButton();
}

// All parameters accepted by conference.dialOut (the Infinity `dial` body).
type DialOutParams = Parameters<typeof plugin.conference.dialOut>[0];

// Dial out to a destination on behalf of the top window and report the outcome back.
async function dialOut(params: DialOutParams): Promise<void> {
  try {
    const participant = await plugin.conference.dialOut(params);
    fireParentMessage('dial-out-success', {
      uuid: participant.uuid,
      displayName: participant.displayName,
    });
  } catch (error) {
    console.error('plugin: external-chat dial-out failed', error);
    fireParentMessage('dial-out-error', {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// Whether a participant is waiting for a host to let them in: in the lobby, or at the PIN prompt. Infinity's own
// `isWaiting` is the lobby alone, but a host can admit somebody from either.
function isAwaitingHost(serviceType: unknown): boolean {
  return serviceType === 'waiting_room' || serviceType === 'ivr';
}

// A participant as the protocol describes one: what the host draws, plus the flags it has to gate its controls on.
interface RosterEntry {
  uuid: ParticipantID;
  displayName: string;
  isWaiting: boolean;
  isHost: boolean;
  isMuted: boolean;
  isClientMuted: boolean;
  isCameraMuted: boolean;
  isPresenting: boolean;
  isSpotlight: boolean;
  raisedHand: boolean;
  can: {
    control: boolean;
    mute: boolean;
    disconnect: boolean;
    transfer: boolean;
    spotlight: boolean;
    fecc: boolean;
    raiseHand: boolean;
    changeLayout: boolean;
  };
}

// Everyone the conference has told us about, by uuid, with the room they are in. Activities report what changed,
// but nobody leaving the lobby is ever one of them, so the main room is also replaced outright by the conference's
// own list whenever the lobby may have changed — see `resyncRoster`.
// `atPinPrompt` stays here rather than in the entry: the top window only needs to know that somebody is waiting, but
// admitting them takes more from the prompt than from the lobby — see `admit`.
const roster = new Map<ParticipantID, { roomId: RoomID; entry: RosterEntry; atPinPrompt: boolean }>();

function toRosterEntry(participant: InfinityParticipant): RosterEntry {
  return {
    uuid: participant.uuid,
    displayName: participant.displayName ?? '',
    isWaiting: isAwaitingHost(participant.serviceType),
    isHost: participant.isHost,
    isMuted: participant.isMuted,
    isClientMuted: participant.isClientMuted,
    isCameraMuted: participant.isCameraMuted,
    isPresenting: participant.isPresenting,
    isSpotlight: participant.isSpotlight,
    raisedHand: participant.raisedHand,
    can: {
      control: participant.canControl,
      mute: participant.canMute,
      disconnect: participant.canDisconnect,
      transfer: participant.canTransfer,
      spotlight: participant.canSpotlight,
      fecc: participant.canFecc,
      raiseHand: participant.canRaiseHand,
      changeLayout: participant.canChangeLayout,
    },
  };
}

// The same, from a participant as Infinity's REST API lists one, read the way the client SDK reads the events.
function fromConferenceList(value: unknown): RosterEntry | undefined {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }

  const participant = value as Record<string, unknown>;
  if (typeof participant.uuid !== 'string' || participant.uuid === '') {
    return undefined;
  }

  const serviceType = participant.service_type;
  const isChair = participant.role === 'chair';
  const isGateway = serviceType === 'gateway';
  const isConference = serviceType === 'conference' || serviceType === 'lecture';
  const displayName = typeof participant.display_name === 'string' && participant.display_name !== ''
    ? participant.display_name
    : typeof participant.uri === 'string' ? participant.uri.replace('sip:', '') : '';
  const buzzTime = typeof participant.buzz_time === 'number' ? participant.buzz_time : 0;
  const spotlight = typeof participant.spotlight === 'number' ? participant.spotlight : 0;

  return {
    uuid: participant.uuid as ParticipantID,
    displayName,
    isWaiting: isAwaitingHost(serviceType),
    isHost: isChair,
    isMuted: participant.is_muted === 'YES',
    isClientMuted: participant.is_client_muted === true,
    isCameraMuted: participant.is_video_muted === true,
    isPresenting: participant.is_presenting === 'YES',
    isSpotlight: spotlight > 0,
    raisedHand: buzzTime > 0,
    can: {
      control: isConference && isChair,
      mute: participant.mute_supported === 'YES',
      disconnect: participant.disconnect_supported === 'YES',
      transfer: participant.transfer_supported === 'YES',
      spotlight: !isGateway,
      fecc: participant.fecc_supported === 'YES',
      raiseHand: !isGateway,
      changeLayout: (isConference || isGateway) && isChair,
    },
  };
}

function publishRoster(): void {
  fireParentMessage('roster', { participants: [...roster.values()].map(({ entry }) => entry) });
}

/**
 * Replaces the main room with the conference's own list of who is in it.
 *
 * Infinity says when somebody arrives in the lobby but never when they leave it — turned away, let in by another
 * host, or hanging up while they wait — and a guest is not told about the lobby at all, so a new host only learns
 * who is waiting by asking. When to ask is the top window's call, through `refresh-roster`: it hears about the
 * lobby from the conference's event sink, which this page has no way to.
 */
function resyncRoster(): void {
  void plugin.conference.requestParticipants({}).then(
    (reply: unknown) => {
      const result = (reply as { data?: { result?: unknown } } | undefined)?.data?.result;
      if (!Array.isArray(result)) {
        return;
      }

      for (const [uuid, { roomId }] of roster) {
        if (roomId === 'main') {
          roster.delete(uuid);
        }
      }

      for (const participant of result) {
        const entry = fromConferenceList(participant);
        if (entry !== undefined) {
          const atPinPrompt = (participant as { service_type?: unknown }).service_type === 'ivr';
          roster.set(entry.uuid, { roomId: 'main', entry, atPinPrompt });
        }
      }

      publishRoster();
    },
    (error: unknown) => {
      console.error('plugin: external-chat roster request failed', error);
    },
  );
}

// Ask the conference for something on the top window's behalf. The protocol answers none of these directly: the
// conference replies by changing, and the change comes back as a roster update. A rejection is a request the
// participant's own flags never allowed in the first place.
/**
 * Who a request is about, as Infinity wants it said: absent when it is about us.
 *
 * Only the three calls that accept an absent participant may be given this — the rest require one, and would be
 * asking about the conference rather than about anybody if it went missing.
 */
function subject(participantUuid: unknown): { participantUuid?: ParticipantID } {
  return participantUuid === selfUuid ? {} : { participantUuid: participantUuid as ParticipantID };
}

function request(name: string, call: Promise<unknown>): void {
  void call.catch((error: unknown) => {
    console.error(`plugin: external-chat ${name} failed`, error);
  });
}

/**
 * Lets somebody in who is waiting for a host. From the lobby that is all it takes, but somebody at the PIN prompt
 * has no role yet — they never entered a PIN that would have given them one — and Infinity keeps them there until
 * they get one. They come in as a guest, as Infinity's own participant list lets them in; a host can promote them
 * once they are in.
 */
function admit(participantUuid: ParticipantID): void {
  request('admit', plugin.conference.admit({ participantUuid }));

  if (roster.get(participantUuid)?.atPinPrompt === true) {
    request('admit', plugin.conference.setRole({ participantUuid, role: 'guest' }));
  }
}

chatButton.onClick.add(() => {
  fireParentMessage('toggle-chat', { active: !isChatAtive });
})

participantsButton.onClick.add(() => {
  fireParentMessage('toggle-participants', { active: !areParticipantsActive });
})

// Fired once the user has joined the call (passed preflight) and the in-meeting
// toolbar — including the Chat button — is visible and accessible.
plugin.events.connected.add(() => {
  fireParentMessage('connected');
  // Ask outright rather than trust that we were listening for the arrival of everyone already in the room.
  resyncRoster();
});

// Fired when the call drops involuntarily (error / server-side disconnect).
plugin.events.disconnected.add((payload) => {
  roster.clear();
  fireParentMessage('disconnected', { userInitiated: false, ...payload });
});

// Fired when the user explicitly clicks "Leave". Web App 3 emits this instead of
// `disconnected` for user-initiated leaves, so we forward both as `disconnected`.
plugin.events.userInitiatedDisconnect.add(() => {
  roster.clear();
  fireParentMessage('disconnected', { userInitiated: true });
});

/**
 * This plugin's own participant, as Infinity numbers it.
 *
 * `mute`, `muteVideo` and `raiseHand` take the participant as optional where every other call requires it, and
 * leaving it out is how the client is told to fill in whoever is asking. The REST endpoints underneath all
 * require a participant either way, so this is a convenience rather than a different request — none of these is
 * a control over your own devices, and there is no call here that is. Muting yourself this way is the
 * conference being told to stop carrying you, not your microphone or camera being switched off.
 */
let selfUuid: ParticipantID | undefined;
let isSelfHost = false;

// The local user's own state. The host needs it to know which of its controls are the user's own and which are
// exercised over somebody else.
plugin.events.me.add(({ participant }) => {
  selfUuid = participant.uuid;
  isSelfHost = participant.isHost;

  fireParentMessage('self', {
    participantUuid: participant.uuid,
    micMuted: participant.isMuted,
    camMuted: participant.isCameraMuted,
    clientMuted: participant.isClientMuted,
    isHost: participant.isHost,
    canControl: participant.canControl,
  });
});

// Somebody joined, left, or changed. The whole roster goes out each time: working out what actually changed is the
// host's business, and it is the half that kept the previous list.
plugin.events.participantsActivities.add((activities) => {
  for (const { roomId, activity } of activities) {
    if (activity.type === ParticipantActivities.Leave) {
      roster.delete(activity.participant.uuid);
    } else {
      roster.set(activity.participant.uuid, {
        roomId,
        entry: toRosterEntry(activity.participant),
        atPinPrompt: activity.participant.serviceType === 'ivr',
      });
    }
  }

  publishRoster();
});

/**
 * The meeting's own Leave button, found by the test id Web App 3's component library gives it.
 *
 * Nothing in the plugin API lets a plugin stand between a user and leaving — `userInitiatedDisconnect` arrives once
 * they are already gone. So the plugin reaches into the page that loaded it instead, which it may do only because
 * the branding manifest grants it `allow-same-origin`. That makes this tied to the Web App 3 version deployed with
 * it: if the button is ever renamed, the click goes through untouched and nobody is asked anything.
 */
const LEAVE_BUTTON = '[data-testid="button-leave"]';

function getAppWindow(): Window | undefined {
  try {
    // Touching the document is what throws when the sandbox keeps us out of it.
    return window.parent.document !== undefined ? window.parent : undefined;
  } catch {
    return undefined;
  }
}

const appWindow = getAppWindow();

// Set while the plugin itself presses Leave, so that the press it was asked for is not stopped all over again.
let isLeaving = false;

// Whether the top window can ask the user to pick a new host. Until it says, it can't: a press held back for a
// window that never answers `select-new-host` — the mobile app, which loads the meeting page on its own — is a host
// who cannot leave at all.
let isHandoverSupported = false;

/**
 * Leaving as the only host can end the meeting for everybody else, so the host is asked to hand over first — but only
 * when there is anybody to hand over to. Who that should be is the top window's call: it already knows how to make a
 * participant a host, and it knows the participants as people rather than as names.
 */
function mustHandOverBeforeLeaving(): boolean {
  if (!isHandoverSupported || !isSelfHost) {
    return false;
  }

  const others = [...roster.values()]
    .map(({ entry }) => entry)
    .filter(({ uuid, isWaiting }) => uuid !== selfUuid && !isWaiting);

  return others.length > 0 && !others.some(({ isHost }) => isHost);
}

function leave(): void {
  const button = appWindow?.document.querySelector<HTMLElement>(LEAVE_BUTTON);
  if (button === null || button === undefined) {
    console.error('plugin: external-chat could not find the Leave button');
    return;
  }

  isLeaving = true;
  try {
    button.click();
  } finally {
    isLeaving = false;
  }
}

/**
 * The meeting's own screen-share button, found the same way as Leave and with the same catch: if it is ever renamed,
 * it stays on the toolbar and the user shares whatever the top window said.
 */
const PRESENTATION_BUTTON = '[data-testid="button-start-presentation"]';

// Whether the top window lets this user share their screen. Until it says, they may, so a host that never sends
// `screen-share` gets the meeting as it always was.
let isScreenShareAllowed = true;

// Whether a presentation is going out from here right now. The button that starts one is the same one that stops it,
// and stopping is never held back — not even when the top window took the permission away mid-presentation.
let isSharingScreen = false;

/**
 * A stylesheet of our own on the meeting page that hides the button for as long as it is in the document. A rule
 * rather than a style on the button itself, because the toolbar is re-rendered at will and the button with it.
 */
const hidePresentationButton = appWindow?.document.createElement('style');
if (hidePresentationButton !== undefined) {
  hidePresentationButton.textContent = `${PRESENTATION_BUTTON} { display: none !important; }`;
}

// Hidden while sharing is not allowed — except during a presentation, which must keep the button that stops it.
function renderPresentationButton(): void {
  if (appWindow === undefined || hidePresentationButton === undefined) {
    return;
  }

  if (!isScreenShareAllowed && !isSharingScreen) {
    appWindow.document.head.append(hidePresentationButton);
  } else {
    hidePresentationButton.remove();
  }
}

plugin.events.presentationConnectionStateChange.add(({ send }) => {
  isSharingScreen = send === 'connecting' || send === 'connected';
  renderPresentationButton();
});

if (appWindow === undefined) {
  console.warn(
    'plugin: external-chat cannot reach the meeting page; the last host will not be asked to hand over, '
    + 'and screen sharing will not be restricted',
  );
} else {
  // Captured on the window, ahead of everything the page itself listens with, so a stopped click never reaches it.
  appWindow.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    if (isLeaving || target?.closest?.(LEAVE_BUTTON) == null || !mustHandOverBeforeLeaving()) {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    fireParentMessage('select-new-host');
  }, true);

  // The button is hidden while sharing is not allowed, so this only matters if it gets pressed anyway — if the page
  // lost our stylesheet, or something else on it presses the button for the user. Infinity itself would still accept
  // a presentation from this participant: only the UI is held back.
  appWindow.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    if (isScreenShareAllowed || isSharingScreen || target?.closest?.(PRESENTATION_BUTTON) == null) {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    request('screen-share toast', plugin.ui.showToast({
      message: t.screenShareNotAllowed,
      isInterrupt: true,
    }));
  }, true);
}

// Listen for the parent window telling us about its chat panel, and asking for the controls we announced.
window.addEventListener('message', (event: MessageEvent) => {
  // Only react to messages from the top window (the page embedding Web App 3),
  // not from this iframe itself or sibling frames.
  if (event.source !== window.top) {
    return;
  }

  if (event.data === null || typeof event.data !== 'object') {
    return;
  }

  const {action, ...data} = event.data as ({ action: string; } & Record<string, any>);

  if (!action?.startsWith(`${NAMESPACE}/`)) {
    console.warn('plugin: external-chat received unknown message from parent:', data);
    return;
  }
  
  console.log(`plugin: external-chat receiving message from parent: ${action}`, data);

  switch (action.split('/').slice(-1)[0]) {
    // The state of the host's chat panel, which is the source of truth for this button: clicking it only asks.
    case 'chat-state':
      setChatActive(data.active === true);
      break;
    // The same for the host's people panel, and for the same reason: the button reflects, it does not decide.
    case 'participants-state':
      setParticipantsActive(data.active === true);
      break;
    // Whether that panel has anything unread. What it looks like here is this plugin's business — a badge.
    case 'chat-unread':
      setBadgeVisible(data.unread === true);
      break;
    case 'dial-out':
      void dialOut({
        // Required parameters.
        role: data.role,
        destination: data.destination,
        protocol: data.protocol,
        // Optional parameters.
        call_type: data.call_type,
        presentation_url: data.presentation_url,
        streaming: data.streaming,
        dtmf_sequence: data.dtmf_sequence,
        source: data.source,
        source_display_name: data.source_display_name,
        remote_display_name: data.remote_display_name,
        text: data.text,
        keep_conference_alive: data.keep_conference_alive,
      });
      break;
    // The rest are host controls, each forwarded straight to Infinity under whatever Infinity calls the same
    // thing. Which of them a given participant accepts is what that participant's `can` flags in the roster say,
    // and Infinity is what enforces it — nothing is decided here.
    case 'mute':
      request(action, plugin.conference.mute({
        ...subject(data.participantUuid),
        mute: data.muted === true,
      }));
      break;
    case 'mute-video':
      request(action, plugin.conference.muteVideo({
        ...subject(data.participantUuid),
        muteVideo: data.muted === true,
      }));
      break;
    case 'admit':
      admit(data.participantUuid as ParticipantID);
      break;
    case 'disconnect':
      request(action, plugin.conference.disconnect({
        participantUuid: data.participantUuid,
      }));
      break;
    case 'spotlight':
      request(action, plugin.conference.spotlight({
        participantUuid: data.participantUuid,
        enable: data.active === true,
      }));
      break;
    case 'raise-hand':
      request(action, plugin.conference.raiseHand({
        ...subject(data.participantUuid),
        raise: data.raised === true,
      }));
      break;
    case 'set-role':
      request(action, plugin.conference.setRole({
        participantUuid: data.participantUuid,
        // A host is what the protocol calls it; a chair is what this endpoint calls it.
        role: data.role === 'host' ? 'chair' : 'guest',
      }));
      break;
    // Sends the participant off to another conference entirely. Guest unless asked otherwise, so that a transfer
    // can never quietly promote anybody, and an empty pin for a target that does not ask for one.
    case 'transfer':
      request(action, plugin.conference.transfer({
        participantUuid: data.participantUuid,
        destination: data.alias,
        role: data.role === 'host' ? 'host' : 'guest',
        pin: data.pin ?? '',
      }));
      break;
    case 'dtmf':
      request(action, plugin.conference.sendDTMF({
        participantUuid: data.participantUuid,
        digits: data.digits,
      }));
      break;
    case 'mute-all-guests':
      request(action, plugin.conference.muteAllGuests({
        mute: data.muted === true,
      }));
      break;
    // The host has answered `select-new-host`, having promoted somebody or chosen not to. Either way the user meant
    // to leave, so the press that was held back is made now.
    case 'leave':
      leave();
      break;
    // Whether the top window answers `select-new-host`. A Leave pressed before it says goes through untouched.
    case 'host-handover':
      isHandoverSupported = data.supported === true;
      break;
    // The top window heard something about the call that Infinity never tells this page.
    case 'refresh-roster':
      resyncRoster();
      break;
    // Whether this user may start sharing their screen, as the top window decides from what it knows about them.
    // Only the button goes away: Infinity itself would still accept a presentation from this participant.
    case 'screen-share':
      isScreenShareAllowed = data.allowed === true;
      renderPresentationButton();
      break;
  }
});

fireParentMessage('ready', { features: FEATURES });
