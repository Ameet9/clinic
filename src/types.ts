export interface Clinic {
  id: number;
  name: string;
  specialty: string;
  address: string | null;
  phone: string | null;
  timezone: string;
  whatsapp_phone_number_id: string | null;
  ref_prefix: string;
  reminder_offsets_minutes: number[];
  booking_window_days: number;
  min_lead_minutes: number;
  default_recall_months: number;
}

export interface Doctor {
  id: number;
  clinic_id: number;
  name: string;
  specialty: string | null;
}

export interface Patient {
  id: number;
  clinic_id: number;
  wa_phone: string;
  name: string;
  consent_at: Date | null;
  marketing_opt_in: boolean;
}

export type AppointmentStatus = 'booked' | 'confirmed' | 'completed' | 'cancelled' | 'no_show';

export interface Appointment {
  id: string; // bigint comes back as string from pg
  clinic_id: number;
  patient_id: number;
  doctor_id: number;
  start_at: Date;
  end_at: Date;
  status: AppointmentStatus;
  reason: string | null;
  source: string;
  follow_up_due_on: string | null;
}

/** An appointment joined with the names the bot and staff need to show. */
export interface AppointmentView extends Appointment {
  patient_name: string;
  wa_phone: string;
  doctor_name: string;
}

export interface Conversation {
  id: number;
  clinic_id: number;
  wa_phone: string;
  profile_name: string | null;
  state: string;
  context: Record<string, unknown>;
  consent_at: Date | null;
  opted_out_at: Date | null;
  handoff_until: Date | null;
  last_inbound_at: Date | null;
}
