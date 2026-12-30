export interface Coach {
  surname?: string;
  introduction?: string;
  avatarKey?: string | null;
  id: string;
  name: string;
}

export interface ManagedCoach extends Coach {
  enabled:boolean;
}

export interface CourseType {
  id: string;
  name: string;
  maxStudents: number;
  refundPercent: number;
}

export interface PublicCourse {
  bookedCount?:number;capacity?:number;
  classKind?: ClassKind;
  id: string;
  title: string;
  coachName: string;
  venue: string;
  startsAt: string;
  endsAt: string;
  courseTypeName: string | null;
}

export interface FamilyReservation {
  id:string; playerId:string; playerName:string; cancelRequestId:string|null; deniedCancelId:string|null;
}
export interface Course extends PublicCourse {
  status?: ClassStatus;
  familyBookings?: FamilyReservation[];
  trainingPlan: string;
  points: number;
  capacity: number;
  bookedCount: number;
  bookedByMe: boolean;
}

export interface PublicSchedule {
  today: string;
  lastDate: string;
  courses: PublicCourse[];
}

export interface Schedule extends PublicSchedule {
  courses: Course[];
  coaches: Coach[];
}

export type FamilyWeekSchedule = (PublicSchedule & { access: 'PUBLIC' })
  | (Omit<Schedule, 'coaches'> & { access: 'MEMBER' });

export interface PrivateSlot {
  startsAt: string;
  endsAt: string;
  points: number;
}

export type BookingSelection =
  | { type: 'GROUP'; classSessionId: string }
  | { type: 'PRIVATE'; coachId: string; startsAt: string; endsAt: string; courseTypeId?: string };

export interface Quote extends PrivateSlot {
  source?: HourSource; hourYear?: number; availableMinutes?: number|null; annual?: boolean;
  title: string;
  coachName: string;
  venue: string;
  refundPoints: number;
}

export interface BookingQuote extends Quote {
  revision: string;
}

export interface Booking extends Quote {
  cancelRequestId?: string | null;
  deniedCancelId?: string | null;
  id: string;
  type: BookingSelection['type'];
  status: 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'REJECTED';
}

export interface PlayerWallet {
  hours: HoursSummary;
  id: string;
  name: string | null;
  jerseyNumber: string | null;
}

export interface Account {
  nextBefore?: number | null;
  balance: number;
  reservedPoints: number;
  ledger: { id: number; delta: number; reason: string; createdAt: string; trainingTitle: string | null; trainingStart: string | null }[];
}

export interface Child {
  name: string;
  birthMonth: string | null;
  gender: 'MALE' | 'FEMALE' | null;
  jerseyNumber?: string;
}

export interface ParentContact {
  name: string;
  phone: string;
}

export interface ApiFailure {
  code: string;
  message: string;
}

export type ClassStatus = 'PUBLISHED' | 'CLOSED';

export interface ClassDraft {
  chargeMinutes?: number;
  classKind?: ClassKind;
  trainingPlan?: string;
  coachIds?: string[];
  courseTypeId?: string | null;
  title: string;
  coachId: string;
  venue: string;
  date: string;
  startMinute: number;
  duration: number;
  capacity: number;
  points: number;
}

export interface ClassPlan extends ClassDraft {
  startMinutes: number[];
  weekdays: number[];
}

export interface ManagedTemplate extends ClassPlan {
  trainingPlan: string;
  courseTypeName: string | null;
  courseTypeMaxStudents: number | null;
  coachIds: string[];
  id: string;
  coachName: string;
  enabled: boolean;
}

export interface ManagedClass extends ClassDraft {
  trainingPlan: string;
  courseTypeMaxStudents: number | null;
  coachIds: string[];
  courseTypeId: string | null;
  courseTypeName: string | null;
  id: string;
  coachName: string;
  startsAt: string;
  endsAt: string;
  status: ClassStatus;
  bookable: boolean;
  bookedCount: number;
  attendees: { userId: string; childName: string; annual?: boolean }[];
}

export type ManagedLesson = (ManagedClass & { type: 'GROUP' }) | {
  type: 'PRIVATE';
  id: string;
  date: string;
  title: string;
  venue: string;
  coachId: string;
  coachName: string;
  startsAt: string;
  endsAt: string;
  childName: string;
};

/** One time slot of a confirmed manual notice. Never a booking selection. */
export interface InternalTraining {
  type: 'INTERNAL';
  id: string;
  noticeId: string;
  revision: number;
  date: string;
  title: string;
  venue: string;
  coachIds: string[];
  coachName: string;
  startsAt: string;
  endsAt: string;
  trainingPlan: string;
  periodCount: number;
}

export type AdminAgendaItem = ManagedLesson | InternalTraining;

export interface ManagedBooking extends Booking {
  userId: string;
  childName: string;
  staffCreated: boolean;
  staffCancelled: boolean;
  canCancel: boolean;
  canApprove: boolean;
}

export interface ManagedUser {
  id: string;
  childName: string | null;
}

export interface ManagedParent extends ManagedUser {
  hours?: HoursSummary; annual?: boolean;
  jerseyNumber: string | null;
  registrationStatus: RegistrationStatus | null;
  contact: ParentContact | null;
  child: Child | null;
}

export interface MinuteWindow {
  start: number;
  end: number;
}

export interface CoachHours {
  windows: MinuteWindow[];
  exceptions: (MinuteWindow & { id: string; reason: string })[];
}

export type StaffLedgerSource = 'OFFLINE_CREDIT' | 'ADJUSTMENT' | 'REVERSAL';

export interface StaffAccount extends Account {
  childName: string | null;
  ledger: (Account['ledger'][number] & {
    source: 'SEED' | 'BOOKING' | 'BOOKING_REFUND' | StaffLedgerSource;
    operator: string | null;
    reference: string | null;
    bookingId: string | null;
    reversalOf: number | null;
    reversalId: number | null;
  })[];
}

export interface CoachLesson {
  status?: ClassStatus;
  classKind?: ClassKind;
  trainingPlan: string | null;
  id: string;
  type: BookingSelection['type'];
  title: string;
  venue: string;
  startsAt: string;
  endsAt: string;
  attendees?: {name:string;annual:boolean}[];
  childNames: string[];
  bookedCount: number;
}

export interface CoachSchedule {
  internalTrainings?: InternalTraining[];
  surname?: string;
  avatarKey: string | null;
  coachName: string;
  from: string;
  to: string;
  lessons: CoachLesson[];
}

export type SessionRole = 'PARENT' | 'COACH' | 'ADMIN';

export interface RoleSession {
  role: SessionRole;
  token: string;
}

export interface WechatLogin {
  accountId: string;
  roles: SessionRole[];
  hasCoachProfile: boolean;
  token: string;
}


export type RegistrationStatus = 'PENDING' | 'APPROVED' | 'RETURNED';

export interface Registration {
  userId: string;
  child: Child;
  contact: ParentContact | null;
  status: RegistrationStatus;
  submittedAt: string;
  reviewedAt: string | null;
  reason: string | null;
  revision: string;
}


export interface PlayerSummary {
  hours?: HoursSummary; annual?: boolean;
  id: string;
  name: string;
  jerseyNumber: string | null;
}
export interface FamilyPlayer extends PlayerSummary {
  kind: 'CREATE' | 'LINK';
  status: 'PENDING' | 'APPROVED' | 'RETURNED';
}
export interface GuardianChoice {
  id: string;
  parentName: string | null;
  wechatIdHint: string | null;
}
export interface ManagedLink {
  parentName: string | null;
  parentId: string;
  wechatIdHint: string | null;
  playerId: string;
  name: string;
  kind: 'CREATE' | 'LINK';
  status: FamilyPlayer['status'] | 'REMOVED';
  revision: string;
}

export interface PrivateBoard {
  slots: PrivateSlot[];
  occupied: { startsAt: string; endsAt: string; mine?: true; venue?: string }[];
}
export interface ClubAnnouncement {
  id: number; title: string; body: string; revision: number; publishedAt: string;
  published: number; isRead?: number;
}
export interface AnnouncementPage { rows: ClubAnnouncement[]; next: number | null }

export type ClassKind = 'LARGE' | 'SMALL';
export type HourSource = ClassKind | 'PASS';
export interface HourBucket {
  available:number; remaining:number; held:number; used:number;
  /** Account details only. Minutes after reversals, across all years and ledger pages. */
  breakdown?: { purchased:number; added:number; charged:number; deducted:number };
}
export interface HoursSummary { year:number; annual:boolean; passUsed:number; large:HourBucket; small:HourBucket }
export interface HourEntry { id:number; kind:string; source:HourSource; year:number; delta:number; minutes:number; reason:string; createdAt:string;
  reversedBy:number|null; trainingTitle:string|null; trainingStart:string|null }
export interface HourAccount extends HoursSummary { currentAnnual:number; entries:HourEntry[]; next:number|null }

/** The server prices one class, including pending seats. Amounts are integer minutes. */
export interface ConversionSeat {
  previous: 'DEBT' | 'KEEP' | 'WAIVE' | 'TRANSFER' | 'UNCHANGED' | null;
  previousDebt: number;
  bookingId: string;
  name: string;
  jersey: string | null;
  state: 'PENDING' | 'CANCELLING' | 'HELD' | 'SETTLED';
  source: HourSource;
  waived: boolean;
  target: HourSource;
  available: number | null;
  shortage: number;
  unchanged: boolean;
}
export interface ConversionPreview {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  from: ClassKind;
  to: ClassKind;
  minutes: number;
  phase: 'BEFORE' | 'DURING' | 'AFTER';
  seats: ConversionSeat[];
  revision: string;
  last: null | { createdAt: string; reason: string; from: ClassKind; to: ClassKind; actor: string;
    debts: number; waived: number; kept: number };
}

export type CreatedClasses = { count: number; created?: { id: string; startsAt: string }[] };
export type SharedCourse = Required<PublicCourse> & { trainingPlan?: string; points?: number };
export type CourseCard = {
  key: string; activityId?: string; currentWeek: boolean; course: SharedCourse;
};
export type CourseLanding = {
  state: 'CLOSED' | 'STARTED' | 'FULL' | 'OPEN' | 'RESTRICTED' | 'BOOKED';
  member: boolean; changed?: boolean; currentWeek?: boolean; course?: SharedCourse;
};
