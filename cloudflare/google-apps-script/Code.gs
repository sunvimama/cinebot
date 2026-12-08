function doPost(event) {
  const properties = PropertiesService.getScriptProperties();
  const expectedSecret = properties.getProperty("EMAIL_WEBHOOK_SECRET");
  const defaultRecipient = (properties.getProperty("EMAIL_TO") || "").trim();

  let payload;
  try {
    payload = JSON.parse(event.postData.contents);
  } catch {
    return jsonResponse({ ok: false, error: "Invalid request" });
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return jsonResponse({ ok: false, error: "Invalid request" });
  }
  if (!expectedSecret || payload.secret !== expectedSecret) {
    return jsonResponse({ ok: false, error: "Unauthorized" });
  }
  if (
    typeof payload.subject !== "string" ||
    payload.subject.length < 1 ||
    payload.subject.length > 200
  ) {
    return jsonResponse({ ok: false, error: "Invalid email content" });
  }

  let deliveries;
  if (Array.isArray(payload.deliveries)) {
    if (payload.deliveries.length > 50) {
      return jsonResponse({ ok: false, error: "Too many email recipients" });
    }
    deliveries = payload.deliveries.map(function (delivery) {
      return {
        to: delivery && delivery.to,
        text: delivery && delivery.text,
      };
    });
    const ownerEmail = (defaultRecipient || "").trim().toLowerCase();
    if (ownerEmail) {
      deliveries = deliveries.filter(function (delivery) {
        return String(delivery.to || "").trim().toLowerCase() !== ownerEmail;
      });
    }
  } else {
    deliveries = [{
      to: payload.to || defaultRecipient,
      text: payload.text,
    }];
  }

  if (deliveries.length === 0) {
    return jsonResponse({ ok: true });
  }
  if (!defaultRecipient && !payload.to && !Array.isArray(payload.deliveries)) {
    return jsonResponse({ ok: false, error: "Email recipient is not configured" });
  }
  if (deliveries.some(function (delivery) {
    return (
      typeof delivery.to !== "string" ||
      delivery.to.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(delivery.to) ||
      typeof delivery.text !== "string" ||
      delivery.text.length < 1 ||
      delivery.text.length > 20000
    );
  })) {
    return jsonResponse({ ok: false, error: "Invalid email delivery" });
  }

  try {
    if (MailApp.getRemainingDailyQuota() < deliveries.length) {
      return jsonResponse({ ok: false, error: "Daily email quota exceeded" });
    }
    deliveries.forEach(function (delivery) {
      MailApp.sendEmail(delivery.to, payload.subject, delivery.text);
    });
    return jsonResponse({ ok: true });
  } catch (error) {
    console.error("Email send failed:", error);
    return jsonResponse({ ok: false, error: "Email sending failed" });
  }
}

function authorizeEmail() {
  MailApp.getRemainingDailyQuota();
}

function jsonResponse(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}
