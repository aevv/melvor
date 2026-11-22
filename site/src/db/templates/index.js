// Hand-made page templates by object type. A template gets the object and returns
// {html, facts} (facts: sentences added to the summary and meta description), or null to
// fall back to the generic page. Types without a template use the generic page.
import { itemTemplate } from "./item.js";
import { skillTemplate } from "./skill.js";

export const templates = {
  Item: itemTemplate,
  Entity: skillTemplate,
};
