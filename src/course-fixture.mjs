export const course = {
  code: 'MAT 204',
  title: 'Applied Calculus',
  section: 'Section A',
  tutor: 'Dr. Amara Mensah',
  duration: 480,
  initialEdge: 222,
  chapters: [
    {
      id: 'intro', start: 0, title: 'A quick introduction',
      heading: 'Functions inside functions',
      formula: 'f(x) = g(h(x))',
      note: 'A composite function uses the output of one function as the input to another. First evaluate the inner function, then the outer function.',
      narration: 'Today we are looking at composite functions. A composite function takes the output of one function and passes it into another.'
    },
    {
      id: 'inner', start: 65, title: 'Finding the inner function',
      heading: 'Identify the inner function',
      formula: 'u = 3x² + 1',
      note: 'For (3x² + 1)⁴, the expression inside the fourth power is the inner function. Set u = 3x² + 1 and write the outer function as u⁴.',
      narration: 'Start with the expression inside the parentheses. Here the inner function is three x squared plus one, and the outer function raises it to the fourth power.'
    },
    {
      id: 'rule', start: 150, title: 'The chain rule',
      heading: 'The chain rule',
      formula: 'dy/dx = dy/du · du/dx',
      note: 'The chain rule multiplies the derivative of the outer function by the derivative of the inner function. For y = (3x² + 1)⁴, dy/du = 4u³ and du/dx = 6x.',
      narration: 'Differentiate the outer function, keeping the inner expression in place. Then multiply by the derivative of the inner function. Both steps matter.'
    },
    {
      id: 'worked', start: 250, title: 'Worked example',
      heading: 'Putting the steps together',
      formula: '24x(3x² + 1)³',
      note: 'Differentiate (3x² + 1)⁴ by multiplying 4(3x² + 1)³ by 6x. The result is 24x(3x² + 1)³.',
      narration: 'The outer derivative is four times the inner expression cubed. Multiply by six x to obtain twenty four x times the inner expression cubed.'
    },
    {
      id: 'practice', start: 345, title: 'Practice and discussion',
      heading: 'Try another example',
      formula: 'd/dx (2x³ + 5)⁴',
      note: 'For (2x³ + 5)⁴, the inner derivative is 6x². Multiply it by 4(2x³ + 5)³ to get 24x²(2x³ + 5)³.',
      narration: 'Try identifying the inner and outer functions in this new example. Remember to multiply the two derivatives.'
    },
    {
      id: 'recap', start: 420, title: 'Lesson recap',
      heading: 'Remember both derivatives',
      formula: 'outer′ × inner′',
      note: 'To use the chain rule, identify the inner and outer functions, differentiate each one, and multiply the derivatives. Check that the inner derivative is included.',
      narration: 'To recap, identify the inner and outer functions, differentiate each, and multiply. Check that you have included the inner derivative.'
    }
  ]
};
