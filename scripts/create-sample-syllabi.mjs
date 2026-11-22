import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sampleDir = join(root, "samples");
await mkdir(sampleDir, { recursive: true });

function pdfString(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
}

function makePdf(objects) {
  const chunks = [Buffer.from("%PDF-1.7\n%Termboard sample\n", "ascii")];
  const offsets = [0];
  let length = chunks[0].length;
  for (let id = 1; id < objects.length; id += 1) {
    const prefix = Buffer.from(`${id} 0 obj\n`, "ascii");
    const suffix = Buffer.from("\nendobj\n", "ascii");
    offsets[id] = length;
    chunks.push(prefix, objects[id], suffix);
    length += prefix.length + objects[id].length + suffix.length;
  }
  const xrefOffset = length;
  let xref = `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) xref += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  const trailer = `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer, "ascii"));
  return Buffer.concat(chunks);
}

function streamObject(dictionary, bytes) {
  return Buffer.concat([
    Buffer.from(`<< ${dictionary} /Length ${bytes.length} >>\nstream\n`, "ascii"),
    bytes,
    Buffer.from("\nendstream", "ascii")
  ]);
}

const syllabusPages = [
  {
    title: "BIOL 101: Foundations of Biology",
    lines: [
      "Spring Quarter 2027 | Instructor: Dr. Rivera",
      "Course overview: cell biology, genetics, and evolution.",
      "Week 1 begins Monday, January 4, 2027.",
      "The course ends Friday, March 19, 2027.",
      "Bring the lab notebook to every Tuesday lab.",
      "All times are local to the university campus."
    ]
  },
  {
    title: "Weekly schedule and readings",
    lines: [
      "Week 2: Chapter 8 reading due January 25, 2027 before lecture.",
      "Week 3: Problem Set 1 due Monday, February 1, 2027.",
      "Friday of Week 5: Midterm 1 in the regular classroom.",
      "Week 6: Read Chapter 11 before Wednesday discussion.",
      "Monday of Week 7: Lab report 2 is due at 5:00 p.m.",
      "Reading dates refer to the day students should finish the reading."
    ]
  },
  {
    title: "Assignments and exams",
    lines: [
      "Midterm 2 will be held March 2, 2027 during lecture.",
      "Research poster draft due March 8, 2027.",
      "Final exam: Thursday, March 18, 2027, 9:00 a.m. to 11:00 a.m.",
      "Late assignments lose 10 percent per day.",
      "Contact the instructor if a schedule conflict arises."
    ]
  }
];

const pageIds = syllabusPages.map((_, index) => 4 + index * 2);
const textObjects = [
  null,
  Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "ascii"),
  Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`, "ascii"),
  Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", "ascii")
];

for (let index = 0; index < syllabusPages.length; index += 1) {
  const pageId = pageIds[index];
  const contentId = pageId + 1;
  const page = syllabusPages[index];
  const commands = ["BT", "/F1 18 Tf", "72 735 Td", `(${pdfString(page.title)}) Tj`, "/F1 12 Tf"];
  for (const line of page.lines) commands.push("0 -34 Td", `(${pdfString(line)}) Tj`);
  commands.push("ET");
  const stream = Buffer.from(commands.join("\n"), "ascii");
  textObjects[pageId] = Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`, "ascii");
  textObjects[contentId] = streamObject("", stream);
}
await writeFile(join(sampleDir, "sample_syllabus.pdf"), makePdf(textObjects));

const width = 1224;
const height = 1584;
const canvas = createCanvas(width, height);
const context = canvas.getContext("2d");
context.fillStyle = "#ffffff";
context.fillRect(0, 0, width, height);
context.fillStyle = "#17213b";
context.font = "bold 36px Arial";
context.fillText("Sample Scanned Syllabus", 120, 155);
context.font = "24px Arial";
context.fillStyle = "#202020";
const scannedLines = [
  "BIOL 101 Spring Quarter 2027",
  "Week 1 begins Monday, January 4, 2027.",
  "Friday of Week 5: Midterm 1 in the regular classroom.",
  "Monday of Week 7: Lab report 2 is due at 5:00 p.m.",
  "Midterm 2 will be held March 2, 2027 during lecture.",
  "Final exam: Thursday, March 18, 2027.",
  "The course ends Friday, March 19, 2027."
];
for (let index = 0; index < scannedLines.length; index += 1) context.fillText(scannedLines[index], 120, 245 + index * 65);
context.strokeStyle = "#d7dce6";
context.lineWidth = 2;
context.strokeRect(74, 80, width - 148, height - 160);
const jpeg = canvas.toBuffer("image/jpeg", 88);
const scannedObjects = [
  null,
  Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "ascii"),
  Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "ascii"),
  Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>", "ascii"),
  streamObject("", Buffer.from("q 612 0 0 792 0 0 cm /Im0 Do Q", "ascii")),
  streamObject(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`, jpeg)
];
await writeFile(join(sampleDir, "sample_scanned_syllabus.pdf"), makePdf(scannedObjects));

console.log("Created sample_syllabus.pdf and sample_scanned_syllabus.pdf");
