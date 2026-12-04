import { AppError, isEitherDayInvitation } from "./services.js";
import { askevaConfirmedTicketTemplate } from "./config.js";

// Supplied AskEVA PDF, pages 2-7 and 28-34. Never log the URL: its
// token query parameter is a credential. No redirects or automatic OTP retries.
const endpoint = "https://backend.askeva.io/v1/message/send-message";
const legacyTicketTemplate = "santa_social_ticket";
const bulkFreeTemplate = "santa_social_bulk_free_ticket";
const eitherDayTemplate = "santa_social_special_invitation_any_dayy";
const text = (value) => ({ type: "text", text: String(value) });
const body = (values) => ({ type: "body", parameters: values.map(text) });
const deliveryError = () =>
  new AppError(
    503,
    "WhatsApp delivery failed. Please try again shortly or contact the organiser.",
  );

export function createAskevaMessaging({
  apiKey = process.env.ASKEVA_API_KEY,
  otpTemplate = process.env.ASKEVA_OTP_TEMPLATE || "santa_social_otp",
  ticketTemplate = process.env.ASKEVA_TICKET_TEMPLATE || legacyTicketTemplate,
  cashReservationTemplate = process.env.ASKEVA_CASH_RESERVATION_TEMPLATE || "",
  language = process.env.ASKEVA_LANGUAGE || "en",
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey?.trim()) throw Error("ASKEVA_API_KEY is required.");
  if (
    ![otpTemplate, ticketTemplate].every((v) => /^[a-z0-9_]+$/.test(v)) ||
    (cashReservationTemplate && !/^[a-z0-9_]+$/.test(cashReservationTemplate)) ||
    !/^[a-z]{2}(?:_[A-Z]{2})?$/.test(language)
  )
    throw Error("Invalid AskEVA template name or language.");

  async function send(mobile, name, components, { bulk = false, languageCode = language } = {}) {
    if (!/^[6-9]\d{9}$/.test(mobile))
      throw Error("Invalid WhatsApp recipient.");
    const url = new URL(endpoint);
    url.searchParams.set("token", apiKey.trim());
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          to: `91${mobile}`,
          type: "template",
          template: {
            name,
            language: { policy: "deterministic", code: languageCode },
            components,
          },
        }),
      });
      const result = await response.json();
      const accepted = result.messages?.find(
        (message) => typeof message.id === "string" && message.id,
      );
      if (bulk && !accepted && response.status >= 400 && response.status < 500 &&
        response.status !== 408 && (result.error || result.code)) {
        const error = deliveryError();
        error.bulkSendOutcome = response.status === 429 ? "THROTTLED" : "REJECTED";
        throw error;
      }
      // HTTP 200 alone is insufficient: provider errors can be JSON bodies.
      if (!response.ok || result.error || result.code || !accepted)
        throw deliveryError();
      return { messageId: accepted.id };
    } catch (error) {
      if (bulk && error.bulkSendOutcome) throw error;
      // Provider bodies/network exceptions may contain tokens or customer data.
      throw deliveryError();
    }
  }

  function validateTicketLink(ticketLink) {
    if (!ticketLink) throw Error("No deliverable ticket for this booking update.");
    const link = new URL(ticketLink);
    if (link.protocol !== "https:" || !/^#ss_[a-f0-9]{64}$/.test(link.hash))
      throw Error("A secure HTTPS ticket link is required.");
  }

  function ticketDetails({ ticketLink, eventDate, name, reference, adults, kids }) {
    validateTicketLink(ticketLink);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate))
      throw Error("Invalid event date.");
    const date = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(new Date(`${eventDate}T00:00:00+05:30`));
    return [name, reference, date, adults, kids];
  }

  return {
    async sendOtp(mobile, otp) {
      if (!/^\d{6}$/.test(otp)) throw Error("Invalid OTP.");
      return send(mobile, otpTemplate, [
        body([otp]),
        {
          type: "button",
          sub_type: "url",
          index: "0",
          parameters: [text(otp)],
        },
      ]);
    },
    async sendBulkFreeTicket(message) {
      if (message.status !== "FREE" || message.method !== "FREE")
        throw Error("A free ticket is required.");
      if (isEitherDayInvitation(message)) {
        validateTicketLink(message.ticketLink);
        const { name, reference, adults, kids, ticketLink } = message;
        const guests = [
          adults ? `${adults} ${adults === 1 ? "Adult" : "Adults"}` : "",
          kids ? `${kids} ${kids === 1 ? "Child" : "Children"}` : "",
        ].filter(Boolean).join(", ");
        return send(message.mobile, eitherDayTemplate, [
          body([name, reference, guests, ticketLink]),
        ], { bulk: true, languageCode: "en" });
      }
      return send(message.mobile, bulkFreeTemplate, [
        body([...ticketDetails(message), message.ticketLink]),
      ], { bulk: true, languageCode: "en" });
    },
    async sendNotification(message) {
      const {
        mobile,
        status,
        amount,
        ticketLink,
        type,
      } = message;
      const useNewTemplate = ticketTemplate === askevaConfirmedTicketTemplate;
      const paidConfirmation = status === "PAID" &&
        (type === "TICKET" || (type === "CASH_CONFIRMED" && useNewTemplate));
      const freeTicket = type === "TICKET" && status === "FREE";
      const cashReservation = type === "CASH_PENDING" &&
        ["PENDING_CASH", "PAID"].includes(status);
      if (!(paidConfirmation || freeTicket || cashReservation))
        throw Error("No deliverable ticket for this booking update.");
      const details = ticketDetails(message);
      const money = new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: "INR",
      }).format(amount / 100);
      const sendConfirmedTemplate = useNewTemplate && paidConfirmation;
      const pendingCashTemplate =
        cashReservation && status === "PENDING_CASH" ? cashReservationTemplate : "";
      const payment =
        status === "PENDING_CASH"
          ? `Cash due: ${money}. ${pendingCashTemplate ? "Please pay at the cash counter." : "Approval required before entry."}`
          : status === "FREE"
            ? "Free ticket"
            : `Paid${sendConfirmedTemplate ? " – " : ": "}${money}`;
      const template = pendingCashTemplate ||
        (useNewTemplate && !sendConfirmedTemplate ? legacyTicketTemplate : ticketTemplate);
      return send(mobile, template, [
        body([...details, payment, ticketLink]),
      ]);
    },
  };
}
