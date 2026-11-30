ALTER TABLE "TicketType"
ADD CONSTRAINT "ticket_quantity_nonnegative"
CHECK (
  "totalQuantity" >= 0
  AND "reservedQuantity" >= 0
  AND "soldQuantity" >= 0
);

ALTER TABLE "TicketType"
ADD CONSTRAINT "ticket_inventory_limit"
CHECK (
  "reservedQuantity" + "soldQuantity" <= "totalQuantity"
);

ALTER TABLE "TicketHold"
ADD CONSTRAINT "hold_quantity_positive"
CHECK ("quantity" > 0);

ALTER TABLE "Booking"
ADD CONSTRAINT "booking_quantity_positive"
CHECK ("quantity" > 0);

ALTER TABLE "Payment"
ADD CONSTRAINT "payment_amount_nonnegative"
CHECK ("amount" >= 0);
