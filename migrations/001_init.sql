-- Core schema for the clinic WhatsApp booking backend.
-- Every clinic-owned table carries clinic_id so one deployment can later serve many clinics.

CREATE TABLE clinics (
  id                       serial PRIMARY KEY,
  name                     text NOT NULL,
  specialty                text NOT NULL DEFAULT 'general',
  address                  text,
  phone                    text,
  timezone                 text NOT NULL DEFAULT 'Asia/Kolkata',
  whatsapp_phone_number_id text UNIQUE,
  ref_prefix               text NOT NULL DEFAULT 'CC',
  -- Minutes before the visit at which reminders go out (default: 2 hours).
  reminder_offsets_minutes int[] NOT NULL DEFAULT '{120}',
  booking_window_days      int NOT NULL DEFAULT 14,
  min_lead_minutes         int NOT NULL DEFAULT 30,
  default_recall_months    int NOT NULL DEFAULT 6,
  created_at               timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE staff_role AS ENUM ('owner', 'doctor', 'receptionist');

-- Doctors are staff with a schedule.
CREATE TABLE staff (
  id         serial PRIMARY KEY,
  clinic_id  int NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name       text NOT NULL,
  role       staff_role NOT NULL,
  specialty  text,
  phone      text,
  email      text,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_clinic_idx ON staff (clinic_id);

-- Weekly working-hours template. weekday follows ISO: 1 = Monday ... 7 = Sunday.
CREATE TABLE doctor_schedules (
  id           serial PRIMARY KEY,
  doctor_id    int NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  weekday      smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  start_time   time NOT NULL,
  end_time     time NOT NULL,
  slot_minutes int NOT NULL DEFAULT 15 CHECK (slot_minutes BETWEEN 5 AND 240),
  break_start  time,
  break_end    time,
  CHECK (start_time < end_time),
  CHECK ((break_start IS NULL) = (break_end IS NULL)),
  CHECK (break_start IS NULL OR break_start < break_end)
);
CREATE INDEX doctor_schedules_doctor_idx ON doctor_schedules (doctor_id, weekday);

-- Leave (whole day when times are null, else a blocked window) and extra hours.
CREATE TYPE schedule_exception_type AS ENUM ('leave', 'extra_hours');
CREATE TABLE schedule_exceptions (
  id         serial PRIMARY KEY,
  doctor_id  int NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  date       date NOT NULL,
  type       schedule_exception_type NOT NULL,
  start_time time,
  end_time   time,
  note       text,
  CHECK ((start_time IS NULL) = (end_time IS NULL)),
  CHECK (start_time IS NULL OR start_time < end_time),
  CHECK (type = 'leave' OR start_time IS NOT NULL)
);
CREATE INDEX schedule_exceptions_doctor_idx ON schedule_exceptions (doctor_id, date);

-- One row per WhatsApp number talking to a clinic. Holds the bot state machine,
-- phone-level consent and opt-out, the staff handoff and the 24-hour window.
CREATE TABLE conversations (
  id                serial PRIMARY KEY,
  clinic_id         int NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  wa_phone          text NOT NULL,
  profile_name      text,
  state             text NOT NULL DEFAULT 'idle',
  context           jsonb NOT NULL DEFAULT '{}'::jsonb,
  consent_at        timestamptz,
  opted_out_at      timestamptz,
  handoff_until     timestamptz,
  assigned_staff_id int REFERENCES staff(id) ON DELETE SET NULL,
  last_inbound_at   timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, wa_phone)
);

-- Phone is the identity; family members may share one phone, so one phone can map to several patients.
CREATE TABLE patients (
  id               serial PRIMARY KEY,
  clinic_id        int NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  wa_phone         text NOT NULL,
  name             text NOT NULL,
  age              int,
  gender           text,
  language         text NOT NULL DEFAULT 'en',
  consent_at       timestamptz,
  marketing_opt_in boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX patients_phone_name_uniq ON patients (clinic_id, wa_phone, lower(name));

CREATE TYPE appointment_status AS ENUM ('booked', 'confirmed', 'completed', 'cancelled', 'no_show');

CREATE TABLE appointments (
  id                bigserial PRIMARY KEY,
  clinic_id         int NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id        int NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  doctor_id         int NOT NULL REFERENCES staff(id),
  start_at          timestamptz NOT NULL,
  end_at            timestamptz NOT NULL,
  status            appointment_status NOT NULL DEFAULT 'booked',
  reason            text,
  source            text NOT NULL DEFAULT 'whatsapp',
  follow_up_due_on  date,
  calendar_event_id text,
  cancelled_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (start_at < end_at)
);
-- The double-booking guard: only one active appointment per doctor per start time.
CREATE UNIQUE INDEX appointments_no_double_booking
  ON appointments (doctor_id, start_at)
  WHERE status IN ('booked', 'confirmed');
CREATE INDEX appointments_clinic_start_idx ON appointments (clinic_id, start_at);
CREATE INDEX appointments_patient_idx ON appointments (patient_id);

-- Audit trail of every message in and out. wa_message_id makes webhook processing idempotent.
CREATE TABLE messages (
  id              bigserial PRIMARY KEY,
  conversation_id int NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction       text NOT NULL CHECK (direction IN ('in', 'out')),
  type            text NOT NULL,
  body            text,
  payload         jsonb,
  template_name   text,
  wa_message_id   text UNIQUE,
  status          text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, id);

-- One job queue for every automated message (reminders and recalls).
CREATE TABLE scheduled_messages (
  id             bigserial PRIMARY KEY,
  clinic_id      int NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id     int NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id bigint REFERENCES appointments(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('reminder', 'recall')),
  send_at        timestamptz NOT NULL,
  status         text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'processing', 'sent', 'cancelled', 'skipped', 'failed')),
  attempts       int NOT NULL DEFAULT 0,
  last_error     text,
  sent_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scheduled_messages_due_idx ON scheduled_messages (send_at) WHERE status = 'pending';
CREATE INDEX scheduled_messages_appointment_idx ON scheduled_messages (appointment_id);
