// utils/leadContext.js
// Lead details an agent is given on a call. Only the fields listed here can ever leave the CRM.
import prisma from "../config/prismaClient.js";
import { outreachCalling } from "./outreachCallingClient.js";

// field -> label the agent sees. Description is last because long text is trimmed first.
const LEAD_FIELDS = {
  customerName: "Name",
  Campaign: "Campaign",
  CustomerType: "Customer type",
  CustomerSubType: "Customer sub type",
  LeadType: "Lead type",
  LeadTemperature: "Lead temperature (internal)",
  City: "City",
  Location: "Location",
  SubLocation: "Sub location",
  Area: "Area",
  Adderess: "Address",
  Email: "Email",
  Facillities: "Facilities",
  Price: "Price",
  ReferenceId: "Reference ID",
  CustomerDate: "Customer date",
  CustomerYear: "Customer year",
  GoogleMap: "Google Map link",
  URL: "URL",
  Description: "Description",
};

const EMPTY_VALUES = ["", "n/a", "na", "-", "null", "undefined"];
const tidy = (v) => String(v ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);

// Returns [{ label, value }]. Never throws: if anything fails, the call goes ahead without details.
export const getLeadContext = async (agentId, customerId) => {
  try {
    if (!agentId || !customerId) return [];
    const { data: agents } = await outreachCalling.listAgents();
    const wanted = agents.find((a) => a.id === agentId)?.leadFields;
    if (!Array.isArray(wanted) || !wanted.length) return [];

    const fields = Object.keys(LEAD_FIELDS).filter((f) => wanted.includes(f));
    if (!fields.length) return [];

    const select = Object.fromEntries(fields.map((f) => [f, true]));
    if (select.Price) select.PriceNumber = true;
    const customer = await prisma.customer.findUnique({ where: { id: String(customerId) }, select });
    if (!customer) return [];

    return fields
      .map((f) => ({
        label: LEAD_FIELDS[f],
        value: tidy(f === "Price" ? customer.Price || customer.PriceNumber : customer[f]),
      }))
      .filter((i) => !EMPTY_VALUES.includes(i.value.toLowerCase()));
  } catch (err) {
    console.error("[LeadContext] lookup failed, calling without details:", err.message);
    return [];
  }
};