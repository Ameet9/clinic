import { DateTime } from 'luxon';
import { now } from '../clock.js';
import { getPool } from '../db/pool.js';
import {
  AppointmentNotFoundError,
  SlotUnavailableError,
  availableDates,
  bookAppointment,
  cancelAppointment,
  confirmAppointment,
  findOrCreatePatient,
  freeSlotsOn,
  getAppointmentView,
  getDoctor,
  getPatient,
  listDoctors,
  nextAvailableSlots,
  rescheduleAppointment,
  upcomingForPhone,
} from '../booking/service.js';
import { scheduleRecall } from '../reminders/scheduler.js';
import type { AppointmentView, Clinic, Conversation } from '../types.js';
import type { InboundMessage, OutboundMessage } from '../whatsapp/types.js';
import { copy } from './copy.js';
import { Messenger, getOrCreateConversation, recordInbound, saveState, updateConversation } from './conversations.js';

/** Conversation states. Button taps carry their own ids, so most states only matter for typed text. */
export type State =
  | 'idle'
  | 'awaiting_consent'
  | 'choosing_doctor'
  | 'choosing_date'
  | 'choosing_time'
  | 'awaiting_name'
  | 'awaiting_reason'
  | 'handoff';

/** What the bot remembers between messages while a booking or change is in progress. */
export interface Context {
  mode?: 'book' | 'reschedule' | 'recall';
  doctorId?: number;
  appointmentId?: string;
  patientId?: number;
  patientName?: string;
  date?: string;
  start?: number; // chosen slot, epoch ms
  reason?: string | null;
  reasonAsked?: boolean;
  [key: string]: unknown;
}

export const HANDOFF_HOURS = 12;

const GREETINGS = new Set([
  'hi',
  'hii',
  'hello',
  'hey',
  'menu',
  'start over',
  'restart',
  'namaste',
  'good morning',
  'good evening',
]);

// Phrases that suggest a medical emergency. The bot never gives medical advice; it points to 112 and alerts staff.
const EMERGENCY = [
  /\bemergency\b/,
  /\bchest pain\b/,
  /\b(can'?t|cannot|unable to|difficulty|trouble) breath/,
  /\bnot breathing\b/,
  /\bunconscious\b/,
  /\bfainted\b/,
  /\b(heavy|severe|lot of) bleeding\b/,
  /\bstroke\b/,
  /\bheart attack\b/,
  /\bseizure\b/,
  /\bsuicid/,
  /\bpoison/,
  /\boverdose\b/,
  /\baccident\b/,
];

export function isEmergency(text: string): boolean {
  const t = text.toLowerCase();
  return EMERGENCY.some((re) => re.test(t));
}

export class Bot {
  constructor(private readonly messenger: Messenger) {}

  /** Entry point for every inbound WhatsApp message. Safe to call twice with the same message. */
  async handle(clinic: Clinic, msg: InboundMessage): Promise<void> {
    const conv = await getOrCreateConversation(clinic.id, msg.from, msg.profileName);
    if (!(await recordInbound(conv, msg))) return; // duplicate delivery from Meta

    const turn = new Turn(clinic, conv, this.messenger);
    try {
      await turn.run(msg);
    } catch (err) {
      await turn.send(copy.error()).catch(() => undefined);
      throw err;
    }
  }
}

/** Handles one inbound message for one conversation. */
class Turn {
  private ctx: Context;

  constructor(
    private readonly clinic: Clinic,
    private readonly conv: Conversation,
    private readonly messenger: Messenger,
  ) {
    this.ctx = { ...(conv.context as Context) };
  }

  send(message: OutboundMessage): Promise<void> {
    return this.messenger.send(this.conv, message);
  }

  private setState(state: State, ctx: Context = this.ctx): Promise<void> {
    this.ctx = ctx;
    return saveState(this.conv, state, ctx);
  }

  async run(msg: InboundMessage): Promise<void> {
    const text = msg.text?.trim() ?? '';
    const replyId = msg.replyId;
    const lower = text.toLowerCase();

    if (!text && !replyId) return this.send(copy.unsupportedMessage());

    if (text && isEmergency(text)) {
      await this.send(copy.emergency());
      return this.startHandoff(false);
    }

    if (lower === 'stop' || lower === 'unsubscribe') return this.optOut();
    if (lower === 'start' && this.conv.opted_out_at) return this.optIn();

    // While staff have the chat, the bot stays quiet on free text. Button taps still work.
    const handoffActive = this.conv.handoff_until && new Date(this.conv.handoff_until) > now();
    if (handoffActive && !replyId) return;
    if (this.conv.state === 'handoff' && !handoffActive) await this.setState('idle', {});

    if (!this.conv.consent_at) return this.handleConsent(replyId);

    if (replyId) return this.handleReply(replyId);
    return this.handleText(text, lower);
  }

  // ---------- consent ----------

  private async handleConsent(replyId: string | undefined): Promise<void> {
    if (replyId === 'consent:yes') {
      await updateConversation(this.conv, { consent_at: now() });
      await getPool().query('UPDATE patients SET consent_at = $3 WHERE clinic_id = $1 AND wa_phone = $2 AND consent_at IS NULL', [
        this.clinic.id,
        this.conv.wa_phone,
        this.conv.consent_at,
      ]);
      return this.showMenu();
    }
    if (replyId === 'consent:no') {
      await this.setState('idle', {});
      return this.send(copy.consentDeclined(this.clinic));
    }
    await this.setState('awaiting_consent', {});
    return this.send(copy.consent(this.clinic));
  }

  // ---------- typed text ----------

  private async handleText(text: string, lower: string): Promise<void> {
    if (GREETINGS.has(lower.replace(/[!.]+$/, ''))) return this.showMenu();

    switch (this.conv.state as State) {
      case 'awaiting_name':
        return this.onPatientName(text);
      case 'awaiting_reason':
        return this.onReason(text);
    }

    if (/\bcancel/.test(lower)) return this.startCancel();
    if (/\b(reschedul|change|postpone|move)/.test(lower)) return this.startRescheduleFromText();
    if (/\b(staff|human|person|agent|reception|call me|talk)\b/.test(lower)) return this.startHandoff(true);
    if (/\b(my appointment|my booking|upcoming)/.test(lower)) return this.showMyAppointments();
    if (/\b(book|appointment|appoint|slot|visit|consult)/.test(lower)) return this.startBooking();

    if (['choosing_doctor', 'choosing_date', 'choosing_time'].includes(this.conv.state)) {
      return this.send(copy.pleaseTapOption());
    }
    return this.showMenu();
  }

  // ---------- button taps ----------

  private async handleReply(id: string): Promise<void> {
    const [kind, a, b] = id.split(':');
    switch (kind) {
      case 'menu':
        if (a === 'book') return this.startBooking();
        if (a === 'mine') return this.showMyAppointments();
        if (a === 'staff') return this.startHandoff(true);
        break;
      case 'consent':
        return this.showMenu();
      case 'doc':
        return this.onDoctor(Number(a));
      case 'dates':
        return this.showDates(true);
      case 'date':
        return this.showTimes(a ?? '', 0);
      case 'slots':
        return this.showTimes(a ?? '', Number(b) || 0);
      case 'slot':
        return this.onSlot(Number(a));
      case 'patient':
        return this.onKnownPatient(Number(a));
      case 'reason':
        return this.onReason(null);
      case 'appt':
        return this.withAppointment(a, (appt) => this.send(copy.appointmentDetails(appt, this.clinic)));
      case 'confirm':
        return this.withAppointment(a, async (appt) => {
          await confirmAppointment(this.clinic, appt.id);
          await this.setState('idle', {});
          return this.send(copy.seeYouSoon());
        });
      case 'resched':
        return this.withAppointment(a, (appt) => this.startReschedule(appt));
      case 'cancel':
        return this.withAppointment(a, (appt) => this.send(copy.confirmCancel(appt, this.clinic)));
      case 'cancelyes':
        return this.withAppointment(a, async (appt) => {
          await cancelAppointment(this.clinic, appt.id);
          await this.setState('idle', {});
          return this.send(copy.cancelled(appt, this.clinic));
        });
      case 'cancelno':
        return this.withAppointment(a, async (appt) => {
          await this.setState('idle', {});
          return this.send(copy.keptAppointment(appt, this.clinic));
        });
      case 'recall':
        if (a === 'stop') return this.optOut();
        if (a === 'book') return this.withPastAppointment(b, (appt) => this.startRecallBooking(appt));
        if (a === 'later') return this.withPastAppointment(b, (appt) => this.snoozeRecall(appt));
        break;
    }
    return this.showMenu();
  }

  // ---------- menu, handoff, opt-out ----------

  private async showMenu(): Promise<void> {
    await this.setState('idle', {});
    return this.send(copy.menu(this.clinic));
  }

  private async startHandoff(notify: boolean): Promise<void> {
    const until = DateTime.fromJSDate(now()).plus({ hours: HANDOFF_HOURS }).toJSDate();
    await updateConversation(this.conv, { handoff_until: until });
    await this.setState('handoff', {});
    if (notify) await this.send(copy.handoff());
  }

  private async optOut(): Promise<void> {
    await updateConversation(this.conv, { opted_out_at: now() });
    await getPool().query('UPDATE patients SET marketing_opt_in = false WHERE clinic_id = $1 AND wa_phone = $2', [
      this.clinic.id,
      this.conv.wa_phone,
    ]);
    // Drop recalls already queued for this phone.
    await getPool().query(
      `UPDATE scheduled_messages SET status = 'cancelled'
       WHERE kind = 'recall' AND status = 'pending'
         AND patient_id IN (SELECT id FROM patients WHERE clinic_id = $1 AND wa_phone = $2)`,
      [this.clinic.id, this.conv.wa_phone],
    );
    await this.setState('idle', {});
    return this.send(copy.optedOut());
  }

  private async optIn(): Promise<void> {
    await updateConversation(this.conv, { opted_out_at: null });
    await getPool().query('UPDATE patients SET marketing_opt_in = true WHERE clinic_id = $1 AND wa_phone = $2', [
      this.clinic.id,
      this.conv.wa_phone,
    ]);
    return this.send(copy.optedIn());
  }

  // ---------- booking ----------

  private async startBooking(): Promise<void> {
    const doctors = await listDoctors(this.clinic.id);
    if (!doctors.length) return this.send(copy.noDoctors());
    if (doctors.length === 1) return this.onDoctor(doctors[0]!.id, { mode: 'book' });
    await this.setState('choosing_doctor', { mode: 'book' });
    return this.send(copy.chooseDoctor(doctors));
  }

  private async onDoctor(doctorId: number, base: Context = { mode: 'book' }): Promise<void> {
    const doctor = await getDoctor(this.clinic.id, doctorId);
    if (!doctor) return this.startBooking();
    this.ctx = { ...base, doctorId };
    return this.showDates(false);
  }

  private async showDates(full: boolean): Promise<void> {
    const doctor = this.ctx.doctorId ? await getDoctor(this.clinic.id, this.ctx.doctorId) : null;
    if (!doctor) return this.startBooking();

    const dates = await availableDates(this.clinic, doctor.id, { excludeAppointmentId: this.ctx.appointmentId });
    if (!dates.length) {
      await this.setState('idle', {});
      return this.send(copy.noDates(doctor, this.clinic));
    }

    let intro = copy.bookingDateIntro();
    if (this.ctx.mode === 'reschedule' && this.ctx.appointmentId) {
      const appt = await getAppointmentView(this.ctx.appointmentId);
      if (appt) intro = copy.rescheduleDateIntro(appt, this.clinic);
    }
    // Rescheduling shows up to three dates as buttons, like the design.
    await this.setState('choosing_date', this.ctx);
    return this.send(copy.chooseDate(intro, dates, this.clinic, now(), full));
  }

  private async showTimes(date: string, offset: number): Promise<void> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return this.showDates(false);
    const doctor = this.ctx.doctorId ? await getDoctor(this.clinic.id, this.ctx.doctorId) : null;
    if (!doctor) return this.startBooking();

    const slots = await freeSlotsOn(this.clinic, doctor.id, date, { excludeAppointmentId: this.ctx.appointmentId });
    if (!slots.length) {
      await this.send(copy.dayFull());
      return this.showDates(false);
    }
    const intro =
      this.ctx.mode === 'reschedule'
        ? copy.rescheduleTimeIntro(date, this.clinic)
        : copy.bookingTimeIntro(doctor, date, this.clinic);
    await this.setState('choosing_time', { ...this.ctx, date });
    return this.send(copy.chooseTime(intro, slots, date, offset, this.clinic));
  }

  private async onSlot(startMs: number): Promise<void> {
    if (!this.ctx.doctorId || !Number.isFinite(startMs)) return this.showMenu();
    const start = new Date(startMs);
    this.ctx.date = DateTime.fromJSDate(start, { zone: this.clinic.timezone }).toISODate() ?? undefined;

    if (this.ctx.mode === 'reschedule') return this.finishReschedule(start);

    this.ctx.start = startMs;
    if (this.ctx.mode === 'recall') return this.finishBooking();

    // A booking that lost its slot to a race comes back here with details already collected.
    if ((this.ctx.patientId || this.ctx.patientName) && this.ctx.reasonAsked) return this.finishBooking();

    const { rows: known } = await getPool().query<{ id: number; name: string }>(
      'SELECT id, name FROM patients WHERE clinic_id = $1 AND wa_phone = $2 ORDER BY created_at LIMIT 3',
      [this.clinic.id, this.conv.wa_phone],
    );
    await this.setState('awaiting_name', this.ctx);
    return this.send(copy.askPatientName(known));
  }

  private async onKnownPatient(patientId: number): Promise<void> {
    const patient = await getPatient(patientId);
    if (!patient || patient.wa_phone !== this.conv.wa_phone || patient.clinic_id !== this.clinic.id || !this.ctx.start) {
      return this.showMenu();
    }
    await this.setState('awaiting_reason', { ...this.ctx, patientId, patientName: patient.name });
    return this.send(copy.askReason(patient.name));
  }

  private async onPatientName(text: string): Promise<void> {
    const name = text.replace(/\s+/g, ' ').trim();
    if (name.length < 2 || name.length > 60 || !/\p{L}/u.test(name) || /\d/.test(name)) {
      return this.send(copy.invalidName());
    }
    await this.setState('awaiting_reason', { ...this.ctx, patientName: name });
    return this.send(copy.askReason(name));
  }

  private async onReason(text: string | null): Promise<void> {
    if (!this.ctx.start) return this.showMenu();
    this.ctx.reason = text ? text.slice(0, 300) : null;
    this.ctx.reasonAsked = true;
    return this.finishBooking();
  }

  private async finishBooking(): Promise<void> {
    const { doctorId, start } = this.ctx;
    if (!doctorId || !start) return this.showMenu();

    let patientId = this.ctx.patientId;
    if (patientId) {
      const patient = await getPatient(patientId);
      if (!patient || patient.wa_phone !== this.conv.wa_phone) return this.showMenu();
    } else if (this.ctx.patientName) {
      patientId = (
        await findOrCreatePatient(getPool(), this.clinic.id, this.conv.wa_phone, this.ctx.patientName, this.conv.consent_at)
      ).id;
      this.ctx.patientId = patientId;
    } else {
      return this.showMenu();
    }

    try {
      const appt = await bookAppointment({
        clinic: this.clinic,
        doctorId,
        patientId,
        start: new Date(start),
        reason: this.ctx.reason ?? null,
      });
      await this.setState('idle', {});
      const view = await getAppointmentView(appt.id);
      return this.send(copy.confirmation(view!, this.clinic));
    } catch (err) {
      if (err instanceof SlotUnavailableError) return this.slotTaken();
      throw err;
    }
  }

  private async slotTaken(): Promise<void> {
    await this.send(copy.slotTaken());
    if (this.ctx.mode === 'recall' || !this.ctx.date) return this.showDates(false);
    return this.showTimes(this.ctx.date, 0);
  }

  // ---------- my appointments, reschedule, cancel ----------

  private async showMyAppointments(): Promise<void> {
    const appts = await upcomingForPhone(this.clinic.id, this.conv.wa_phone);
    await this.setState('idle', {});
    if (!appts.length) return this.send(copy.noUpcoming());
    if (appts.length === 1) return this.send(copy.appointmentDetails(appts[0]!, this.clinic));
    return this.send(copy.pickAppointment('Your upcoming appointments:', appts, this.clinic));
  }

  private async startCancel(): Promise<void> {
    const appts = await upcomingForPhone(this.clinic.id, this.conv.wa_phone);
    await this.setState('idle', {});
    if (!appts.length) return this.send(copy.noUpcoming());
    if (appts.length === 1) return this.send(copy.confirmCancel(appts[0]!, this.clinic));
    return this.send(copy.pickAppointment('Which appointment do you want to change?', appts, this.clinic));
  }

  private async startRescheduleFromText(): Promise<void> {
    const appts = await upcomingForPhone(this.clinic.id, this.conv.wa_phone);
    if (!appts.length) {
      await this.setState('idle', {});
      return this.send(copy.noUpcoming());
    }
    if (appts.length === 1) return this.startReschedule(appts[0]!);
    await this.setState('idle', {});
    return this.send(copy.pickAppointment('Which appointment do you want to change?', appts, this.clinic));
  }

  private async startReschedule(appt: AppointmentView): Promise<void> {
    this.ctx = { mode: 'reschedule', appointmentId: appt.id, doctorId: appt.doctor_id };
    return this.showDates(false);
  }

  private async finishReschedule(start: Date): Promise<void> {
    if (!this.ctx.appointmentId) return this.showMenu();
    try {
      const appt = await rescheduleAppointment(this.clinic, this.ctx.appointmentId, start);
      await this.setState('idle', {});
      const view = await getAppointmentView(appt.id);
      return this.send(copy.rescheduled(view!, this.clinic));
    } catch (err) {
      if (err instanceof SlotUnavailableError) return this.slotTaken();
      if (err instanceof AppointmentNotFoundError) {
        await this.setState('idle', {});
        return this.send(copy.appointmentNotFound());
      }
      throw err;
    }
  }

  /** Runs `fn` on an active appointment that belongs to this phone, or explains that it is gone. */
  private async withAppointment(id: string | undefined, fn: (appt: AppointmentView) => Promise<void>): Promise<void> {
    const appt = id && /^\d+$/.test(id) ? await getAppointmentView(id) : null;
    const ok =
      appt &&
      appt.clinic_id === this.clinic.id &&
      appt.wa_phone === this.conv.wa_phone &&
      ['booked', 'confirmed'].includes(appt.status) &&
      appt.end_at > now();
    if (!ok) return this.send(copy.appointmentNotFound());
    return fn(appt);
  }

  // ---------- recall ----------

  /** Like withAppointment, for the past (completed) visit a recall refers to. */
  private async withPastAppointment(id: string | undefined, fn: (appt: AppointmentView) => Promise<void>): Promise<void> {
    const appt = id && /^\d+$/.test(id) ? await getAppointmentView(id) : null;
    if (!appt || appt.clinic_id !== this.clinic.id || appt.wa_phone !== this.conv.wa_phone) {
      return this.send(copy.appointmentNotFound());
    }
    return fn(appt);
  }

  private async startRecallBooking(past: AppointmentView): Promise<void> {
    const doctor = await getDoctor(this.clinic.id, past.doctor_id);
    if (!doctor) return this.startBooking();
    this.ctx = {
      mode: 'recall',
      doctorId: doctor.id,
      patientId: past.patient_id,
      reason: 'Follow-up check-up',
      reasonAsked: true,
    };
    const slots = await nextAvailableSlots(this.clinic, doctor.id, 9);
    if (!slots.length) {
      await this.setState('idle', {});
      return this.send(copy.noDates(doctor, this.clinic));
    }
    await this.setState('choosing_time', this.ctx);
    return this.send(copy.recallSlots(doctor.name, slots, this.clinic));
  }

  private async snoozeRecall(past: AppointmentView): Promise<void> {
    const sendAt = DateTime.fromJSDate(now()).plus({ months: 1 }).toJSDate();
    await scheduleRecall(getPool(), this.clinic, past, sendAt);
    await this.setState('idle', {});
    return this.send(copy.recallSnoozed());
  }
}
