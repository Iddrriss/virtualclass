export const defaultQuiz = {
  title: 'Chain rule checkpoint',
  description: 'Check your understanding of the inner and outer functions.',
  questions: [
    { id: 'q1', type: 'choice', text: 'What is the inner function in (3x² + 1)⁴?', options: ['4u³', '3x² + 1', '6x', 'x⁴'], answer: 1, points: 1, explanation: 'The expression inside the parentheses is the inner function.' },
    { id: 'q2', type: 'choice', text: 'Which expression is the derivative of (3x² + 1)⁴?', options: ['4(3x² + 1)³', '24x(3x² + 1)³', '12x(3x² + 1)³', '24x(3x² + 1)⁴'], answer: 1, points: 1, explanation: 'Multiply 4(3x² + 1)³ by the inner derivative 6x.' },
    { id: 'q3', type: 'number', text: 'What is the derivative of 3x² + 1 when x = 2?', answer: 12, points: 1, explanation: 'The derivative is 6x, which equals 12 at x = 2.' }
  ]
};

export function seed() {
  return {
    sessionStart: Date.now(), quiz: structuredClone(defaultQuiz), quizOpen: true,
    messages: [
      { id: 'm1', author: 'Dr. Amara Mensah', initials: 'AM', role: 'tutor', text: 'Welcome back! Today we’re working through the chain rule. Feel free to ask questions as we go.', at: Date.now() - 180000, sample: true },
      { id: 'm2', author: 'Daniel Okoro', initials: 'DO', role: 'learner', text: 'Could we revisit how to identify the inner function?', at: Date.now() - 120000, sample: true },
      { id: 'm3', author: 'Priya Shah', initials: 'PS', role: 'learner', text: 'The example helped. Is the inner derivative always multiplied at the end?', at: Date.now() - 65000, sample: true }
    ],
    directMessages: [
      { id: 'd1', author: 'Dr. Amara Mensah', role: 'tutor', text: 'Hi Maya, send me a note here if you would like to revisit a step privately.', at: Date.now() - 120000, sample: true }
    ],
    bookmarks: [], attempts: [], rewinds: [], submissions: [], resources: [], published: false,
    attendance: [
      { id: 'a1', name: 'Daniel Okoro', at: Date.now(), sample: true },
      { id: 'a2', name: 'Priya Shah', at: Date.now(), sample: true }
    ],
    notifications: [
      { id: 'n1', title: 'Lesson preview started', text: 'Applied Calculus is ready to follow.', audience: 'learner', at: Date.now() - 180000 },
      { id: 'n2', title: 'Checkpoint open', text: 'Chain rule checkpoint is available in class.', audience: 'learner', at: Date.now() - 60000 }
    ],
    readNotifications: { learner: [], tutor: [] },
    events: [
      { id: 'lesson', title: 'Applied Calculus · Live lesson', start: new Date(Date.now() + 86400000).toISOString(), minutes: 60, type: 'Lesson' },
      { id: 'deadline', title: 'Chain rule practice due', start: new Date(Date.now() + 172800000).toISOString(), minutes: 15, type: 'Deadline' }
    ]
  };
}

