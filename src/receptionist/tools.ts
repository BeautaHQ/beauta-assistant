import type OpenAI from "openai";

import {
  cancelBooking,
  checkAvailability,
  createBooking,
  findBookings,
  isSlotFree,
  joinWaitlist,
  rescheduleBooking,
} from "../clients/beautaApi";
import { mergeBooking, missingFields } from "../call/booking";
import { prisma } from "../clients/prisma";
import { offerable } from "../salon/slots";
import type { CallSession } from "../call/session";
import type { FaqTopic, Intent } from "./intent";
import { notOpenYet } from "./prompt";
import type { Step } from "./steps";

/**
 * What the receptionist can actually do, as opposed to talk about.
 *
 * There is no tool for the price list any more — the whole catalogue is in the
 * opening instructions, so the only things left here are the three that change
 * the world.
 */
export const TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "check_availability",
      description:
        "Free start times for a service on one date. Call before offering or confirming any time — never guess what is free. An empty list means the day is full.",
      parameters: {
        type: "object",
        properties: {
          serviceId: { type: "number", description: "An id from the price list" },
          date: { type: "string", description: "YYYY-MM-DD in the salon's timezone" },
          addonIds: { type: "array", items: { type: "number" } },
        },
        required: ["serviceId", "date"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_booking",
      description:
        "Make the booking in the briefing. Only after the caller has heard the whole thing read back and said yes.",
      parameters: {
        type: "object",
        properties: {
          callerConfirmed: {
            type: "boolean",
            description:
              "True only if the caller has just said yes to the booking read back to them.",
          },
        },
        required: ["callerConfirmed"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "transfer_to_staff",
      description:
        "Put the caller through to someone at the salon. Use when they ask for a person, or when something is beyond you — a complaint, a question about their bill, anything the price list and the diary cannot answer. Say you are putting them through before calling it. Phone calls only.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "check_gift_card",
      description:
        "Look a gift card up by its code and say what is left on it. Call as soon as the caller gives a code; never guess a balance.",
      parameters: {
        type: "object",
        properties: {
          code: { type: "string", description: "The code as the caller gave it" },
        },
        required: ["code"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_booking",
      description:
        "Find the customer's existing booking so it can be moved or cancelled. Ask for the phone number the booking was made with and which day the appointment is on — not the exact time. On a signed-in chat their number is already known: ask only the day.",
      parameters: {
        type: "object",
        properties: {
          phone: { type: "string", description: "The number as they said or typed it; on a signed-in chat, the number from the briefing" },
          date: { type: "string", description: "YYYY-MM-DD the appointment is on" },
        },
        required: ["phone", "date"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_booking",
      description:
        "Cancel the booking found by find_booking. Only after reading it back and hearing them say yes. Takes no arguments: it cancels the one that was found.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "reschedule_booking",
      description:
        "Move the booking found by find_booking to a new day and time. The service, extras and number of people do not change. Check the new time with check_availability first, as for a new booking.",
      parameters: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD they want to move to" },
          time: { type: "string", description: "HH:mm they want to move to" },
        },
        required: ["date", "time"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "join_waitlist",
      description:
        "Put the customer on the waitlist for a day that is full, so the salon can contact them if something frees up. No exact time is needed; the window they asked for is already taken down. Only after reading it back and hearing their yes.",
      parameters: {
        type: "object",
        properties: {
          serviceId: { type: "number" },
          date: { type: "string", description: "YYYY-MM-DD they want" },
          firstName: { type: "string" },
          lastName: { type: "string" },
          phone: { type: "string" },
          addonIds: { type: "array", items: { type: "number" } },
        },
        required: ["serviceId", "date", "firstName", "lastName", "phone"],
      },
    },
  },
];

type Args = Record<string, any>;

/**
 * Nothing is moved or cancelled before the caller has heard what it is.
 *
 * Requiring merely a separate turn was not enough: asked "could I make it two
 * o'clock?", the model treated the question as agreement and moved the
 * appointment on the spot. So the same gate the new bookings use applies here
 * — a turn the model itself labelled REVIEW, where it said out loud what it
 * was about to do.
 */
const notReadBackYet = (session: CallSession, verb: string): string | null => {
  if (session.reviewed) return null;
  return refuse(
    "not_read_back",
    `Read the booking out first — what it is, when it is, and what you are about to do to it — and wait for them to say yes. "Could I make it two?" is a question, not a yes, and nothing is ${verb} until they have agreed.`,
  );
};

/**
 * Which number an existing booking is looked up under.
 *
 * A call carries caller ID, and the number they read out has to be it. A
 * signed-in chat has the number its OTP proved. An anonymous chat has only
 * what they type: the number the booking was made with, together with the
 * day, is taken as enough to identify it — a deliberate trade of proof for
 * convenience, since the alternative was sending them away to sign in.
 */
const numberToSearch = (session: CallSession, typed: unknown): string | { refused: string } => {
  if (session.channel === "PHONE") {
    // The number they read out must be the one they ring from; the query
    // uses caller ID, so a misheard digit cannot widen the search.
    return sameNumber(String(typed ?? ""), session.phone)
      ? session.phone
      : {
          refused: refuse(
            "phone_mismatch",
            "That is not the number this call is coming from. Say you can only change a booking from the number it was made on, and offer to take a message.",
          ),
        };
  }
  if (session.customer?.how === "signed-in") return session.phone;
  const cleaned = String(typed ?? "").replace(/[\s()-]/g, "");
  return cleaned.replace(/\D/g, "").length >= 8
    ? cleaned
    : { refused: refuse("bad_phone", "That is not a full phone number. Ask for the number the booking was made with.") };
};

/**
 * A day the salon has not opened for booking yet.
 *
 * The booking site's calendar simply does not show such days; the diary
 * endpoint itself does not know the rule, so it is applied here before
 * anything is checked, booked, moved or waitlisted that far out.
 */
const beyondWindow = (session: CallSession, date: unknown): string | null => {
  if (typeof date !== "string" || !notOpenYet(session, date)) return null;
  return refuse(
    "not_open_yet",
    `${date} is not open for booking yet: the salon only takes bookings up to ${session.salon.bookingUntil}. Say so plainly — it is not full, and there is no waitlist for it — and offer a day up to that date or to check back nearer the time.`,
  );
};

/** Two numbers written differently. The last nine digits settle it. */
const sameNumber = (a: string | undefined, b: string | undefined) => {
  const digits = (value: string | undefined) => (value ?? "").replace(/\D/g, "").slice(-9);
  const left = digits(a);
  return left.length >= 6 && left === digits(b);
};

/**
 * Extras only exist against the service that lists them.
 *
 * The price list shows them nested under each service, but prose is not a
 * constraint: the same extra appears under a dozen services, and nothing in
 * the wording stops one being attached to a service that does not offer it.
 * beauta-api takes the ids as given, so the booking would simply come out
 * wrong — a price and a duration for something the salon does not do.
 */
const strayAddons = (
  session: CallSession,
  serviceId: number,
  addonIds: number[] | undefined,
): number[] => {
  const allowed = session.catalogue?.addonsByService.get(serviceId);
  if (!allowed) return [];
  const ids = new Set(allowed.map((addon) => addon.id));
  return (addonIds ?? []).filter((id) => !ids.has(id));
};

/** A refusal the model can act on: what was wrong, and what to do instead. */
const refuse = (error: string, note: string, extra: Args = {}) =>
  JSON.stringify({ ok: false, error, note, ...extra });

/**
 * Runs one tool and returns what the model should see.
 *
 * Two things happen here that a prompt alone could not do. Arguments are
 * checked against what the call has actually established — a model that says
 * "gel removal" and books an acrylic full set is stopped here rather than
 * apologised for afterwards. And what a tool learns is written back into the
 * session, so the next turn is briefed on it.
 *
 * Failures come back as text rather than thrown: the caller is on the line, and
 * a receptionist that says it cannot reach the diary and offers to take a
 * message is far better than one that goes silent mid-sentence.
 */
/**
 * Which tools this one turn is allowed, by what the turn is for.
 *
 * The prompt already says "only book on CONFIRM"; this is what makes it so.
 * A turn labelled REVIEW is handed no create_booking at all, so the model
 * cannot book a caller who has only said their name, however sure it feels.
 * The diary is reachable from every turn that talks about times, and from a
 * move, which needs it for the new time. Everything else gets nothing.
 */
const TOOLS_BY_NAME = new Map(
  TOOLS.flatMap((tool) => (tool.type === "function" ? [[tool.function.name, tool] as const] : [])),
);

const pick = (...names: string[]) =>
  names.map((name) => {
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) throw new Error(`no such tool: ${name}`);
    return tool;
  });

export const toolsFor = (
  intent: Intent,
  step: Step | null,
  session: CallSession,
  topic: FaqTopic | null = null,
): OpenAI.Chat.Completions.ChatCompletionTool[] | undefined => {
  // The diary is read in code before the reply is written, so no step of a
  // booking needs a tool to look at it. The one tool left is the one that
  // books — and the waitlist, for a day the diary came back empty for.
  if (step === "BOOK") return pick("create_booking");
  if (step && step !== "REVIEW" && session.offered?.slots.length === 0) return pick("join_waitlist");

  // A question about a gift card may come with a code; the balance is read, not guessed.
  if (intent === "FAQ" && topic === "GIFTCARD") return pick("check_gift_card");

  switch (intent) {
    case "CONFIRM":
      // Only ever reached while changing a booking; a new one has step BOOK.
      return session.managing ? pick("reschedule_booking", "cancel_booking") : undefined;
    case "MANAGE":
      return pick("find_booking", "check_availability", "reschedule_booking", "cancel_booking");
    case "TRANSFER":
      return pick("transfer_to_staff");
    default:
      return undefined;
  }
};

export const runTool = async (
  name: string,
  args: Args,
  session: CallSession,
): Promise<string> => {
  const answer = await dispatch(name, args, session);
  session.toolsThisTurn.push({ name, args, result: answer });

  /*
   * A failed tool is always written down, whether or not anyone is debugging.
   *
   * The model turns one into "I can't reach the diary right now" and moves on,
   * which is the right thing to say to a caller and tells whoever reads the
   * logs nothing at all. A real call ended up transferred to the salon and the
   * only record of why was that sentence.
   *
   * Refusals go here too — a booking stopped by a guard is worth seeing, and
   * they are rare.
   */
  try {
    const parsed = JSON.parse(answer) as { ok?: boolean; error?: string; note?: string };
    if (parsed.ok === false) {
      console.error(
        JSON.stringify({
          level: 40,
          event: "tool_refused",
          tool: name,
          error: parsed.error,
          note: parsed.note,
          conversationId: session.conversationId,
          callSid: session.callSid,
        }),
      );
    }
  } catch {
    // Not JSON, so not one of ours to interpret.
  }

  if (process.env.VOICE_DEBUG) {
    console.error(`  -> ${name}(${JSON.stringify(args)})`);
    console.error(`     ${answer.slice(0, 300)}`);
  }
  return answer;
};

const dispatch = async (
  name: string,
  args: Args,
  session: CallSession,
): Promise<string> => {
  try {
    switch (name) {
      case "check_availability": {
        const closedDay = beyondWindow(session, args.date);
        if (closedDay) return closedDay;
        // An empty catalogue means the price list never loaded, not that the
        // salon sells nothing — say which, so the reply is not a shrug.
        if (session.catalogue && session.catalogue.serviceIds.size === 0) {
          return refuse(
            "price_list_unavailable",
            "The price list did not load for this call, so nothing can be checked or booked. Apologise, and offer to take a message or put them through.",
          );
        }
        if (session.catalogue && !session.catalogue.serviceIds.has(args.serviceId)) {
          return refuse(
            "unknown_service",
            "That service id is not on the price list. Use one from the list you were given.",
          );
        }

        /*
         * One day per turn, unless the last one was full. The caller named a
         * day; looking at the two after it is the model running ahead, and it
         * costs a real second of silence each time.
         */
        if (session.checksThisTurn > 0 && session.offered) {
          const sameDay =
            session.offered.date === args.date &&
            session.offered.serviceId === args.serviceId;
          if (sameDay || session.offered.slots.length > 0) {
            return refuse(
              "already_checked",
              sameDay
                ? `You already have the times for ${args.date}. Say them to the caller now — asking again returns the same answer.`
                : `You already have times for ${session.offered.date}. Offer those and let the caller ask for another day.`,
            );
          }
        }
        session.checksThisTurn += 1;

        const stray = strayAddons(session, args.serviceId, session.booking.addonIds);
        if (stray.length > 0) {
          return refuse(
            "addon_not_for_service",
            `Extras ${stray.join(", ")} are not listed under that service. Offer only the ones under it in the price list.`,
          );
        }

        const result = await checkAvailability({
          organizationId: session.salon.organizationId,
          serviceId: args.serviceId,
          date: args.date,
          // From the booking, not from the arguments: the extras and the number
          // of people were settled before the diary was asked anything, and a
          // model that forgets to repeat them would get times for a shorter
          // appointment than the one it is about to make.
          addonIds: session.booking.addonIds,
          quantity: session.booking.quantity ?? 1,
        });

        // Remembered so create_booking can be held to it.
        session.offered = {
          serviceId: args.serviceId,
          date: result.date,
          slots: result.availableSlots,
        };

        return JSON.stringify({
          ok: true,
          date: result.date,
          full: result.availableSlots.length === 0,
          // Every free time, grouped by part of day. Which two or three to
          // actually say is the model's call, not this function's.
          offer: offerable(result.availableSlots),
        });
      }

      case "create_booking": {
        const tooFarOut = beyondWindow(session, session.booking.date);
        if (tooFarOut) return tooFarOut;
        if (session.bookingPublicId) {
          return refuse(
            "already_booked",
            "This caller is already booked. Tell them it is done rather than booking again.",
            { reference: session.bookingPublicId },
          );
        }

        /*
         * From the state, not the arguments. What the caller asked for was
         * taken down and checked before this turn began; the one thing the
         * model knows that the state does not is whether they just said yes.
         * Asked to repeat the service id, it repeated one the briefing never
         * showed it — zero — and overwrote a real one.
         */
        const wanted = { ...session.booking, confirmed: args.callerConfirmed === true };

        const gaps = missingFields(wanted);
        if (gaps.length > 0) {
          return refuse(
            "not_ready",
            `Ask the caller for the ${gaps[0]} first, then book. Do not book yet.`,
            { missing: gaps },
          );
        }

        if (session.differentDays) {
          return refuse("different_days", "Everyone in one booking is on the same day. Ask which one day suits them all, or book one person now and the other afterwards.");
        }
        if (session.unclearParty) {
          return refuse("unclear_party", `It is not clear who has what: ${session.unclearParty} Ask that first.`);
        }
        if (!session.reviewed) {
          return refuse(
            "not_reviewed",
            "Nothing has been read back yet. Take one REVIEW turn first — the service, any extras, the day, the time, their first and last name — and wait for them to say yes. Their name alone is not a yes.",
          );
        }

        /*
         * The check worth the most: the time has to be one the diary gave us,
         * for the service we asked the diary about. It is what stops a
         * plausible-sounding slot the model half-remembers from becoming a real
         * appointment nobody is staffed for.
         */
        const offered = session.offered;
        if (!offered || offered.date !== wanted.date) {
          return refuse(
            "availability_not_checked",
            `Call check_availability for ${wanted.date} first and offer a time it returns.`,
          );
        }
        if (offered.serviceId !== wanted.serviceId) {
          return refuse(
            "service_changed",
            "Availability was checked for a different service. Check it again for this one.",
          );
        }
        // One booking per start time: the first, and any further ones a party gave.
        const startTimes = [wanted.time!, ...wanted.moreTimes];
        const notOffered = startTimes.filter((value) => !offered.slots.includes(value));
        if (notOffered.length > 0) {
          return refuse(
            "time_not_free",
            `${notOffered.join(", ")} ${notOffered.length === 1 ? "is" : "are"} not free. Offer one of the times that are, or the waitlist.`,
            { available: offered.slots },
          );
        }

        /*
         * One last look before committing. The list this was checked against
         * may be minutes old by now, and beauta-api would reject the booking
         * anyway — but as an error, which the receptionist can only relay as
         * not being able to reach the diary. Asking first turns that into a
         * sentence the caller can act on.
         */
        for (const startTime of startTimes) {
          const stillFree = await isSlotFree({
            organizationId: session.salon.organizationId,
            serviceId: wanted.serviceId!,
            date: wanted.date!,
            time: startTime,
            addonIds: wanted.addonIds,
            quantity: wanted.quantity ?? 1,
          });
          if (!stillFree?.isAvailable) {
            // The day has moved on, so throw away what we thought we knew.
            session.offered = null;
            return refuse(
              "just_taken",
              `${startTime} has gone since you offered it. Say so, check ${wanted.date} again, and offer what is left.`,
            );
          }
        }

        /*
         * Made one after another, as the website would have made them. If one
         * fails part-way, the ones before it stand, and the reply says which
         * were made and which were not — a caller told "it's done" when one
         * of three failed would turn up with a friend nobody is expecting.
         */
        const made: { time: string; reference: string }[] = [];
        const failed: string[] = [];
        for (const startTime of startTimes) {
          try {
            const booking = await createBooking({
              organizationId: session.salon.organizationId,
              firstName: wanted.firstName!,
              lastName: wanted.lastName!,
              phone: wanted.phone!,
              email: wanted.email,
              serviceId: wanted.serviceId!,
              addonIds: wanted.addonIds,
              quantity: wanted.quantity ?? 1,
              startTime: `${wanted.date} ${startTime}`,
              /*
               * No note. customerNotes is the customer's own field, shown to the
               * salon as something they wrote — putting "booked with the AI
               * receptionist" there puts words in their mouth and takes up the one
               * place they had to say something real.
               *
               * Which channel took it is `source`, and the calendar already reads
               * it out beside who scheduled the booking.
               */
              source: session.channel === "CHAT" ? "AI_CHAT" : "AI_CALL",
            });
            if (booking?.bookingPublicId) made.push({ time: startTime, reference: booking.bookingPublicId });
            else failed.push(startTime);
          } catch {
            failed.push(startTime);
          }
        }

        if (made.length === 0) throw new Error("booking was not created");

        /*
         * The rest of the party, each their own booking of one person at the
         * same time, made after the first so the diary checks each against
         * the ones already made. A family comes together or not at all: if
         * one cannot be made, the ones just made are cancelled again.
         */
        if (wanted.others.length > 0) {
          const partyMade: { reference: string; time: string }[] = [];
          let partyFailed: string | null = null;
          for (const person of wanted.others) {
            try {
              const theirTime = person.time ?? wanted.time!;
              const free = await isSlotFree({
                organizationId: session.salon.organizationId, serviceId: person.serviceId, date: wanted.date!, time: theirTime, addonIds: person.addonIds, quantity: 1,
              });
              if (!free?.isAvailable) { partyFailed = person.serviceName; break; }
              const booking = await createBooking({
                organizationId: session.salon.organizationId,
                firstName: wanted.firstName!, lastName: wanted.lastName!, phone: wanted.phone!, email: wanted.email,
                serviceId: person.serviceId, addonIds: person.addonIds, quantity: 1,
                startTime: `${wanted.date} ${theirTime}`,
                source: session.channel === "CHAT" ? "AI_CHAT" : "AI_CALL",
              });
              if (booking?.bookingPublicId) partyMade.push({ reference: booking.bookingPublicId, time: theirTime });
              else { partyFailed = person.serviceName; break; }
            } catch {
              partyFailed = person.serviceName;
              break;
            }
          }
          if (partyFailed) {
            for (const reference of [...made, ...partyMade].map((item) => item.reference)) {
              await cancelBooking({ organizationId: session.salon.organizationId, bookingPublicId: reference }).catch(() => undefined);
            }
            session.offered = null;
            session.reviewed = false;
            return refuse(
              "party_not_free",
              `The time for ${partyFailed} is no longer free, so nothing was booked for anyone. Say so, check the day again and offer times that work.`,
            );
          }
          made.push(...partyMade);
        }

        session.booking = wanted;
        session.bookingPublicId = made[0]!.reference;
        session.bookingPublicIds.push(...made.map((item) => item.reference));

        return JSON.stringify({
          ok: true,
          booked: true,
          reference: session.bookingPublicId,
          bookings: made,
          ...(failed.length > 0
            ? { notBooked: failed, note: "Tell them which times were booked and that the others were not; offer to try those again." }
            : {}),
        });
      }

      case "join_waitlist": {
        const notYet = beyondWindow(session, args.date);
        if (notYet) return notYet;
        // Everything comes from what is taken down, not from the model's copy.
        const held = session.booking;
        const firstName = held.firstName?.trim() || args.firstName;
        const lastName = held.lastName?.trim() || args.lastName;
        if (!firstName || !lastName) {
          return refuse("not_ready", "Get their first and last name before adding them.");
        }
        // Same gate as a booking: nothing is written before they have heard it all and said yes.
        if (!session.reviewed) {
          return refuse("not_reviewed", "Read the waitlist request back — service, people, day, window, name, number — and wait for their yes.");
        }

        // The window they asked for, kept in code; open ends cover the rest of the day.
        const from = session.waitlistWindow?.from ?? "08:00";
        const to = session.waitlistWindow?.to ?? "21:00";
        // The service, day and extras are the ones already taken down and
        // checked, never the model's copy: it put the wrong service id here.
        const serviceId = held.serviceId ?? args.serviceId;
        const date = held.date ?? args.date;
        if (!serviceId || !date) return refuse("not_ready", "Settle the service and the day first.");
        await joinWaitlist({
          organizationId: session.salon.organizationId,
          firstName,
          lastName,
          phone: held.phone ?? args.phone ?? session.phone,
          serviceId,
          addonIds: held.serviceId ? held.addonIds : (args.addonIds ?? []),
          slots: [{ startTime: `${date} ${from}`, endTime: `${date} ${to}` }],
          // A waitlist entry holds one person; a group is kept in the note so the salon sees it.
          notes: [
            (held.quantity ?? 1) > 1 ? `Group of ${held.quantity} people.` : null,
            held.others.length > 0 ? `Also: ${held.others.map((person) => person.serviceName).join(", ")} (one person each).` : null,
            session.waitlistWindow ? `Wants ${from}–${to}.` : "Any time that day.",
            session.channel === "CHAT" ? "Added by the AI receptionist in chat." : "Added by the AI receptionist over the phone.",
          ].filter(Boolean).join(" "),
        });

        session.waitlisted = true;
        session.booking = mergeBooking(session.booking, { serviceId, date, firstName, lastName });

        return JSON.stringify({ ok: true, waitlisted: true });
      }

      case "transfer_to_staff": {
        if (session.channel !== "PHONE") {
          return refuse(
            "chat_cannot_transfer",
            "There is no call to put through in chat. Give them the salon's number, or offer to take a message.",
          );
        }
        if (!session.salon.staffPhone) {
          return refuse(
            "no_staff_number",
            "This salon has no second number to put callers through to. Say nobody is free to take the call and offer to take a message.",
          );
        }

        // The socket does the handing over; this only says it should.
        session.transferring = true;
        return JSON.stringify({ ok: true, transferring: true });
      }

      case "check_gift_card": {
        /*
         * Read straight from the database, as every read here is. The code is
         * the card's own secret — whoever holds it can spend it at checkout —
         * so telling its holder the balance gives away nothing they do not
         * already have. Compared without case or spaces: a code read out on
         * the phone arrives as "a b c 1 2 3".
         */
        const code = String(args.code ?? "").replace(/[\s-]/g, "").toUpperCase();
        if (!code) return JSON.stringify({ found: false, reason: "no code given" });

        const card = await prisma.purchasedGiftCard.findFirst({
          where: {
            organizationId: session.salon.organizationId,
            code: { equals: code, mode: "insensitive" },
          },
          select: { balance: true, initialAmount: true, expiresAt: true, status: true },
        });
        if (!card) return JSON.stringify({ found: false, reason: "no card with that code at this salon" });

        /*
         * The same three checks beauta-api makes before a card is spent:
         * status, date, balance. Spelled out as one sentence, because handed a
         * bare date the model read a card good until 2027 as "expired on".
         */
        const expired = card.expiresAt.getTime() < Date.now() || card.status === "EXPIRED";
        const date = card.expiresAt.toISOString().slice(0, 10);
        const state = expired
          ? `expired on ${date}, cannot be used`
          : card.status === "REDEEMED" || card.balance <= 0
            ? "fully used up, nothing left on it"
            : card.status !== "ACTIVE"
              ? `${card.status.toLowerCase()}, cannot be used`
              : `active, valid until ${date}`;
        return JSON.stringify({
          found: true,
          balance: card.balance,
          originalValue: card.initialAmount,
          state,
          usable: state.startsWith("active"),
        });
      }

      case "find_booking": {
        const phone = numberToSearch(session, args.phone);
        if (typeof phone !== "string") return phone.refused;

        const found = await findBookings({
          organizationId: session.salon.organizationId,
          phone,
          date: args.date,
        });

        if (found.length === 0) {
          return refuse(
            "not_found",
            `No booking on ${args.date} for that number. Say so plainly — do not search around it or guess another day. Ask whether the day might be a different one, or offer to take a message.`,
          );
        }

        // A fresh booking to talk about, so the right to act on it starts again.
        session.reviewed = false;

        if (found.length > 1) {
          // Their own day, so listing it is safe, and only they can tell the
          // two apart.
          session.managing = null;
          return JSON.stringify({
            ok: true,
            several: found.map((one) => ({
              at: one.startTime,
              service: one.serviceName,
            })),
            note: "More than one that day. Ask which, then call find_booking again once they have said.",
          });
        }

        session.managing = found[0]!;
        return JSON.stringify({ ok: true, booking: found[0] });
      }

      case "cancel_booking": {
        if (!session.managing) {
          return refuse("nothing_found", "Find the booking first with find_booking.");
        }
        const tooSoon = notReadBackYet(session, "cancelled");
        if (tooSoon) return tooSoon;

        await cancelBooking({
          organizationId: session.salon.organizationId,
          bookingPublicId: session.managing.bookingPublicId,
        });

        const cancelled = session.managing;
        session.managing = null;
        return JSON.stringify({ ok: true, cancelled: true, was: cancelled.startTime });
      }

      case "reschedule_booking": {
        const moving = session.managing;
        if (!moving) {
          return refuse("nothing_found", "Find the booking first with find_booking.");
        }
        const early = notReadBackYet(session, "moved");
        if (early) return early;

        /*
         * The same check a new booking gets, for the same reason: the service,
         * its extras and the number of people are unchanged, so the new time
         * has to be free for exactly that much work. Asked here rather than
         * trusted, because the times offered may be minutes old.
         */
        const notOpen = beyondWindow(session, args.date);
        if (notOpen) return notOpen;

        const free = await isSlotFree({
          organizationId: session.salon.organizationId,
          serviceId: moving.serviceId!,
          date: args.date,
          time: args.time,
          addonIds: moving.addonIds,
          quantity: moving.quantity,
        });

        if (!free?.isAvailable) {
          return refuse(
            "time_not_free",
            `${args.time} on ${args.date} is not free for that appointment. Offer what is, or another day.`,
          );
        }

        await rescheduleBooking({
          organizationId: session.salon.organizationId,
          bookingPublicId: moving.bookingPublicId,
          newStartTime: `${args.date} ${args.time}`,
        });

        session.managing = { ...moving, startTime: `${args.date} ${args.time}` };
        return JSON.stringify({
          ok: true,
          moved: true,
          from: moving.startTime,
          to: `${args.date} ${args.time}`,
        });
      }

      default:
        return refuse("no_such_tool", `There is no tool named ${name}.`);
    }
  } catch (error) {
    return refuse("call_failed", (error as Error).message);
  }
};
