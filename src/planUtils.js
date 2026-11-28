// Tiny shared values used by App.jsx AND phase2.jsx.
// Kept in their own module so phase2.jsx (Plans / Settings /
// legal pages) can be lazy-loaded without pulling these into
// the first-load bundle.

export function getPlanId(planValue) {
  return planValue === "pro" ? "pro" : "free";
}

// --------------------------------------------------------
// SAMPLE LECTURE (onboarding)
// --------------------------------------------------------
// A short general-knowledge lecture, embedded as text so a
// new user can try Summary / Flashcards / Quiz instantly
// without uploading anything.

export const SAMPLE_LECTURE_TEXT = `Photosynthesis: How Plants Make Food from Sunlight

Photosynthesis is the process by which green plants, algae, and some bacteria convert sunlight, water, and carbon dioxide into food and oxygen. It is one of the most important biological processes on Earth, because nearly all life depends on it, either directly or indirectly, for energy and oxygen.

The word photosynthesis comes from two Greek words: "photo", meaning light, and "synthesis", meaning to put together. In simple terms, plants use light energy to put together simple molecules into energy-rich food. The overall chemical equation is: six molecules of carbon dioxide plus six molecules of water, in the presence of sunlight and chlorophyll, produce one molecule of glucose and six molecules of oxygen.

Photosynthesis takes place mainly in the leaves of plants, inside tiny organelles called chloroplasts. Chloroplasts contain a green pigment called chlorophyll, which absorbs sunlight, mostly in the blue and red parts of the spectrum, and reflects green light — which is why leaves look green. Inside the chloroplast, the process happens in two main stages: the light-dependent reactions and the light-independent reactions, also called the Calvin cycle.

The light-dependent reactions take place in the thylakoid membranes of the chloroplast. When chlorophyll absorbs sunlight, the light energy splits water molecules into hydrogen ions, electrons, and oxygen gas. The oxygen is released into the air as a by-product — this is the oxygen we breathe. The light energy is also used to produce two energy-carrying molecules, ATP and NADPH, which store energy for the next stage.

The second stage, the Calvin cycle, takes place in the stroma, the fluid part of the chloroplast. Here, the ATP and NADPH produced in the first stage provide the energy to fix carbon dioxide from the air into glucose and other sugars. These sugars are the plant's food. The plant uses glucose immediately for energy through respiration, stores it as starch for later use, or converts it into cellulose to build cell walls and grow.

Several factors affect the rate of photosynthesis. Light intensity matters: more light generally increases the rate, up to a point where other factors become limiting. Carbon dioxide concentration also matters, because carbon dioxide is a raw material. Temperature matters too, because the enzymes of the Calvin cycle work best in a moderate range — too cold and the reactions slow down, too hot and the enzymes are damaged. Water availability is equally important: when water is scarce, plants close tiny pores in their leaves called stomata to save water, but closed stomata also block carbon dioxide from entering, which slows photosynthesis.

Photosynthesis matters far beyond the plant itself. It produces almost all the oxygen in our atmosphere, and it forms the base of nearly every food chain on Earth. Herbivores eat plants, carnivores eat herbivores, and decomposers break down dead organisms — all of this energy originally came from sunlight captured by photosynthesis. Fossil fuels such as coal, oil, and natural gas are also ancient stored sunlight: they formed from the remains of photosynthetic organisms buried millions of years ago.

In summary, photosynthesis converts light energy into chemical energy stored in glucose, releases oxygen, and sustains life on Earth. Understanding it helps us understand food production, climate, and why protecting forests and green spaces matters for everyone.`;
