// Every patient-facing message lives here, so wording can change without touching the flow.
// Wording follows the WhatsApp bot screens in the Figma design.

import { appointmentRef, dateLabel, fmtLongDate, fmtShortDate, fmtTime, isoShortDate, local } from '../booking/format.js';
import type { Interval } from '../booking/slots.js';
import type { AppointmentView, Clinic, Doctor } from '../types.js';
import { LIMITS, type ListRow, type OutboundMessage } from '../whatsapp/types.js';

const ids = {
  menuBook: 'menu:book',
  menuMine: 'menu:mine',
  menuStaff: 'menu:staff',
  consentYes: 'consent:yes',
  consentNo: 'consent:no',
  moreDates: 'dates:more',
  skipReason: 'reason:skip',
  recallStop: 'recall:stop',
  doctor: (id: number) => `doc:${id}`,
  date: (iso: string) => `date:${iso}`,
  moreTimes: (iso: string, offset: number) => `slots:${iso}:${offset}`,
  slot: (start: Date) => `slot:${start.getTime()}`,
  patient: (id: number) => `patient:${id}`,
  appointment: (id: string) => `appt:${id}`,
  confirm: (id: string) => `confirm:${id}`,
  reschedule: (id: string) => `resched:${id}`,
  cancel: (id: string) => `cancel:${id}`,
  cancelYes: (id: string) => `cancelyes:${id}`,
  cancelNo: (id: string) => `cancelno:${id}`,
  recallBook: (id: string) => `recall:book:${id}`,
  recallLater: (id: string) => `recall:later:${id}`,
};
export { ids as buttonIds };

/** Buttons when the options fit WhatsApp's 3-button limit, otherwise a list message. */
export function choice(body: string, options: ListRow[], listLabel: string): OutboundMessage {
  if (options.length <= LIMITS.maxButtons && options.every((o) => o.title.length <= LIMITS.buttonTitle)) {
    return { kind: 'buttons', body, buttons: options.map(({ id, title }) => ({ id, title })) };
  }
  return { kind: 'list', body, buttonLabel: listLabel, rows: options.slice(0, LIMITS.maxListRows) };
}

const text = (body: string): OutboundMessage => ({ kind: 'text', body });
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

export const copy = {
  menu: (clinic: Clinic): OutboundMessage => ({
    kind: 'buttons',
    body: `*Welcome to ${clinic.name}!*\nI can book, change or cancel your appointment. What would you like to do?`,
    buttons: [
      { id: ids.menuBook, title: 'Book appointment' },
      { id: ids.menuMine, title: 'My appointments' },
      { id: ids.menuStaff, title: 'Talk to staff' },
    ],
  }),

  consent: (clinic: Clinic): OutboundMessage => ({
    kind: 'buttons',
    body:
      `*Welcome to ${clinic.name}!*\n` +
      'Before we start: to manage your appointments we store your phone number, the patient name and the reason for the visit, ' +
      'and use them only for your care at this clinic. Do you agree?',
    buttons: [
      { id: ids.consentYes, title: 'I agree' },
      { id: ids.consentNo, title: 'No thanks' },
    ],
  }),

  consentDeclined: (clinic: Clinic) =>
    text(
      'No problem, we will not store your details. ' +
        (clinic.phone ? `You can call the clinic on ${clinic.phone} to book.` : 'You can call or visit the clinic to book.') +
        ' Send "Hi" if you change your mind.',
    ),

  unsupportedMessage: () => text('Sorry, I can only read text messages and button taps for now. Send "Hi" to see the menu.'),

  pleaseTapOption: () => text('Please tap one of the options above, or send "menu" to start over.'),

  noDoctors: () => text('Online booking is not available right now. Please call the clinic to book.'),

  chooseDoctor: (doctors: Doctor[]) =>
    choice(
      'Which doctor would you like to see?',
      doctors.map((d) => ({ id: ids.doctor(d.id), title: d.name, description: d.specialty ?? undefined })),
      'Choose doctor',
    ),

  noDates: (doctor: Doctor, clinic: Clinic) =>
    text(
      `Sorry, ${doctor.name} has no free times in the next ${clinic.booking_window_days} days. ` +
        'Send "menu" to choose another doctor, or "staff" to talk to us.',
    ),

  /** Date picker. Short form: up to 2 dates plus "See more dates"; full form: a list of every bookable date. */
  chooseDate: (intro: string, dates: string[], clinic: Clinic, now: Date, full: boolean): OutboundMessage => {
    const rows = dates.map((d) => ({ id: ids.date(d), title: dateLabel(d, clinic.timezone, now) }));
    if (!full && rows.length > LIMITS.maxButtons) {
      return choice(intro, [...rows.slice(0, 2), { id: ids.moreDates, title: 'See more dates' }], 'Choose date');
    }
    return choice(intro, rows, 'Choose date');
  },

  bookingDateIntro: () => 'Great. Pick a date:',

  rescheduleDateIntro: (appt: AppointmentView, clinic: Clinic) =>
    `Sure. Your current booking is ${fmtShortDate(appt.start_at, clinic.timezone)}, ${fmtTime(appt.start_at, clinic.timezone)} ` +
    `with ${appt.doctor_name}. Pick a new date:`,

  /** Time picker for one date, paged so it fits a list message. */
  chooseTime: (intro: string, slots: Interval[], date: string, offset: number, clinic: Clinic): OutboundMessage => {
    const page = slots.slice(offset);
    const rows: ListRow[] = page.map((s) => ({ id: ids.slot(s.start), title: fmtTime(s.start, clinic.timezone) }));
    if (rows.length > LIMITS.maxListRows) {
      const shown = rows.slice(0, LIMITS.maxListRows - 1);
      shown.push({ id: ids.moreTimes(date, offset + shown.length), title: 'See more times' });
      return choice(intro, shown, 'Choose time');
    }
    return choice(intro, rows, 'Choose time');
  },

  bookingTimeIntro: (doctor: Doctor, date: string, clinic: Clinic) =>
    `${doctor.name} · ${isoShortDate(date, clinic.timezone)}\nAvailable times:`,

  rescheduleTimeIntro: (date: string, clinic: Clinic) => `Available times on ${isoShortDate(date, clinic.timezone)}:`,

  dayFull: () => text('Sorry, that day has just filled up. Please pick another date.'),

  slotTaken: () => text('Sorry, that time was just taken. Here are the latest free times.'),

  askPatientName: (known: Array<{ id: number; name: string }>): OutboundMessage => {
    if (!known.length) return text("Please type the patient's full name.");
    const options = known
      .filter((p) => p.name.length <= LIMITS.buttonTitle)
      .slice(0, LIMITS.maxButtons)
      .map((p) => ({ id: ids.patient(p.id), title: p.name }));
    if (!options.length) return text("Please type the patient's full name.");
    return {
      kind: 'buttons',
      body: "Who is this appointment for? Tap a name, or type the patient's full name if it is someone else.",
      buttons: options,
    };
  },

  invalidName: () => text("Please type the patient's full name (letters only, up to 60 characters)."),

  askReason: (name: string): OutboundMessage => ({
    kind: 'buttons',
    body: `Thanks ${firstName(name)}. What is the reason for the visit? (optional)`,
    buttons: [{ id: ids.skipReason, title: 'Skip' }],
  }),

  confirmation: (appt: AppointmentView, clinic: Clinic): OutboundMessage => ({
    kind: 'buttons',
    body:
      '*Appointment confirmed*\n\n' +
      `Doctor: ${appt.doctor_name}\n` +
      `Date: ${fmtLongDate(appt.start_at, clinic.timezone)}\n` +
      `Time: ${fmtTime(appt.start_at, clinic.timezone)}\n` +
      `Patient: ${appt.patient_name}\n` +
      `Ref: ${appointmentRef(clinic, appt.id)}\n\n` +
      `${clinic.name}${clinic.address ? ', ' + clinic.address : ''}. Please arrive 10 minutes early.`,
    buttons: [
      { id: ids.reschedule(appt.id), title: 'Reschedule' },
      { id: ids.cancel(appt.id), title: 'Cancel' },
    ],
  }),

  rescheduled: (appt: AppointmentView, clinic: Clinic) =>
    text(
      '*Rescheduled*\n' +
        `Now on ${fmtLongDate(appt.start_at, clinic.timezone).replace(/ \d{4}$/, '')} at ${fmtTime(appt.start_at, clinic.timezone)} ` +
        `with ${appt.doctor_name}. Ref ${appointmentRef(clinic, appt.id)}.`,
    ),

  noUpcoming: (): OutboundMessage => ({
    kind: 'buttons',
    body: 'You have no upcoming appointments.',
    buttons: [
      { id: ids.menuBook, title: 'Book appointment' },
      { id: ids.menuStaff, title: 'Talk to staff' },
    ],
  }),

  appointmentDetails: (appt: AppointmentView, clinic: Clinic): OutboundMessage => ({
    kind: 'buttons',
    body:
      `${fmtLongDate(appt.start_at, clinic.timezone)} at ${fmtTime(appt.start_at, clinic.timezone)}\n` +
      `${appt.doctor_name} · ${appt.patient_name}\nRef ${appointmentRef(clinic, appt.id)}` +
      (appt.status === 'confirmed' ? ' · Confirmed' : ''),
    buttons: [
      { id: ids.reschedule(appt.id), title: 'Reschedule' },
      { id: ids.cancel(appt.id), title: 'Cancel' },
    ],
  }),

  pickAppointment: (intro: string, appts: AppointmentView[], clinic: Clinic) =>
    choice(
      intro,
      appts.map((a) => ({
        id: ids.appointment(a.id),
        title: `${fmtShortDate(a.start_at, clinic.timezone)}, ${fmtTime(a.start_at, clinic.timezone)}`,
        description: `${a.patient_name} · ${a.doctor_name}`,
      })),
      'Appointments',
    ),

  confirmCancel: (appt: AppointmentView, clinic: Clinic): OutboundMessage => ({
    kind: 'buttons',
    body:
      `Do you want to cancel your appointment on ${fmtLongDate(appt.start_at, clinic.timezone).replace(/ \d{4}$/, '')} ` +
      `at ${fmtTime(appt.start_at, clinic.timezone)} with ${appt.doctor_name}?`,
    buttons: [
      { id: ids.cancelYes(appt.id), title: 'Yes, cancel' },
      { id: ids.cancelNo(appt.id), title: 'No, keep it' },
      { id: ids.reschedule(appt.id), title: 'Reschedule instead' },
    ],
  }),

  cancelled: (appt: AppointmentView, clinic: Clinic) =>
    text(`*Cancelled*\nYour appointment ${appointmentRef(clinic, appt.id)} is cancelled. Send "Hi" anytime to book again.`),

  keptAppointment: (appt: AppointmentView, clinic: Clinic) =>
    text(
      `Great, your appointment on ${fmtShortDate(appt.start_at, clinic.timezone)} at ${fmtTime(appt.start_at, clinic.timezone)} is still on.`,
    ),

  appointmentNotFound: () =>
    text('I could not find that appointment. It may already be cancelled or finished. Send "Hi" to see the menu.'),

  seeYouSoon: () => text('See you soon!'),

  /** Free-form reminder, sent inside the 24-hour window. */
  reminder: (appt: AppointmentView, clinic: Clinic, now: Date): OutboundMessage => ({
    kind: 'buttons',
    body: `*Reminder*\n${reminderSentence(appt, clinic, now)}`,
    buttons: [
      { id: ids.confirm(appt.id), title: "I'll be there" },
      { id: ids.reschedule(appt.id), title: 'Reschedule' },
      { id: ids.cancel(appt.id), title: 'Cancel' },
    ],
  }),

  /** Free-form recall, sent inside the 24-hour window. */
  recall: (appt: AppointmentView, clinic: Clinic, now: Date): OutboundMessage => ({
    kind: 'buttons',
    body: `*Time for your check-up*\n${recallSentence(appt, now)}`,
    buttons: [
      { id: ids.recallBook(appt.id), title: 'Book check-up' },
      { id: ids.recallLater(appt.id), title: 'Remind me in 1 month' },
      { id: ids.recallStop, title: 'Stop reminders' },
    ],
  }),

  recallSlots: (doctorName: string, slots: Interval[], clinic: Clinic) =>
    choice(
      `Next available with ${doctorName}:`,
      [
        ...slots.map((s) => ({
          id: ids.slot(s.start),
          title: `${fmtShortDate(s.start, clinic.timezone)}, ${fmtTime(s.start, clinic.timezone)}`,
        })),
        { id: ids.moreDates, title: 'See more dates' },
      ],
      'Choose time',
    ),

  recallSnoozed: () => text("OK, I'll remind you again in a month."),

  optedOut: () =>
    text(
      "Done. You won't get check-up reminders from us. Reminders for appointments you book will still come. Send START to turn check-up reminders back on.",
    ),

  optedIn: () => text('Check-up reminders are back on. Send "Hi" to see the menu.'),

  handoff: () => text("OK, I've asked our team to reply. A staff member will message you here during clinic hours."),

  emergency: () =>
    text(
      'If this is a medical emergency, please call *112* now or go to the nearest hospital emergency department. ' +
        "I'm an automated assistant and can't give medical advice. I've also alerted our clinic team.",
    ),

  error: () => text('Sorry, something went wrong on our side. Please try again, or send "staff" to talk to us.'),
};

export function reminderSentence(appt: AppointmentView, clinic: Clinic, now: Date): string {
  const start = local(appt.start_at, clinic.timezone);
  const today = local(now, clinic.timezone).startOf('day');
  const dayDiff = Math.round(start.startOf('day').diff(today, 'days').days);
  const when = dayDiff === 0 ? 'today' : dayDiff === 1 ? 'tomorrow' : `on ${fmtShortDate(appt.start_at, clinic.timezone)}`;
  const minutes = Math.round((appt.start_at.getTime() - now.getTime()) / 60_000);
  const hours = Math.round(minutes / 60);
  const inText = minutes < 90 ? `in ${minutes} minutes` : hours < 24 ? `in ${hours} hours` : null;
  return (
    `Hi ${firstName(appt.patient_name)}, your appointment with ${appt.doctor_name} is ${when} at ` +
    `${fmtTime(appt.start_at, clinic.timezone)}${inText ? ` (${inText})` : ''}.`
  );
}

export function recallSentence(appt: AppointmentView, now: Date): string {
  const months = Math.max(1, Math.round((now.getTime() - appt.start_at.getTime()) / (30.44 * 24 * 3600_000)));
  return (
    `Hi ${firstName(appt.patient_name)}, it has been ${months} month${months === 1 ? '' : 's'} since your last visit with ` +
    `${appt.doctor_name}. Would you like to book a routine check-up?`
  );
}
