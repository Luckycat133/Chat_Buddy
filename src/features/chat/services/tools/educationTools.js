import {
    KNOWLEDGE_NODES,
    QUIZ_BANK,
    findTopicByKeyword,
    checkMissingPrerequisites,
} from '../../../../data/knowledgeGraph';
import {
    getLearnerProfile,
    markAsMastered,
    markAsInProgress,
    recordStruggle,
} from '../../../../data/learnerProfile';
import { evaluate, derivative, simplify } from 'mathjs/number';

export function checkPrerequisitesTool(topicKeyword) {
    if (!topicKeyword) return 'Error: No topic provided';

    const topic = findTopicByKeyword(topicKeyword);
    if (!topic) {
        return `[Prerequisites Check] Topic "${topicKeyword}" not found in knowledge graph.`;
    }

    const profile = getLearnerProfile();
    const missing = checkMissingPrerequisites(topic.id, profile.mastered);
    if (missing.length === 0) {
        return `[Prerequisites Check] ✅ Student has all prerequisites for "${topic.title}". Ready to learn!`;
    }

    const missingNames = missing.map((id) => KNOWLEDGE_NODES[id]?.title || id).join(', ');
    return `[Prerequisites Check] ⚠️ Missing prerequisites for "${topic.title}":
${missingNames}

Recommendation: Review these topics first before proceeding.`;
}

export function executeMathTool(expression) {
    if (!expression) return 'Error: No expression provided';

    try {
        const result = evaluate(expression);
        let output = `[Math Result]\nExpression: ${expression}\nResult: ${result}`;

        if (expression.includes('x') && !expression.includes('=')) {
            try {
                const deriv = derivative(expression, 'x').toString();
                output += `\nDerivative: ${deriv}`;
            } catch (_derivError) {
                // Derivative not applicable
            }
        }

        try {
            const simplified = simplify(expression).toString();
            if (simplified !== expression) {
                output += `\nSimplified: ${simplified}`;
            }
        } catch (_simplifyError) {
            // Simplification not applicable
        }

        return output;
    } catch (e) {
        return `[Math Error] ${e.message}\nTip: Check syntax. Examples: "2+2", "sqrt(16)", "derivative('x^2', 'x')"`;
    }
}

export function generateQuizTool(topicKeyword) {
    if (!topicKeyword) return 'Error: No topic provided';

    const topic = findTopicByKeyword(topicKeyword);
    const quizzes = topic && QUIZ_BANK[topic.id] ? QUIZ_BANK[topic.id] : null;

    if (!quizzes || quizzes.length === 0) {
        return `[Quiz Generation] No pre-made quiz for "${topicKeyword}".
Generating custom quiz...

Please create 2-3 multiple choice questions about "${topicKeyword}" to test the student's understanding.`;
    }

    const quiz = quizzes[Math.floor(Math.random() * quizzes.length)];
    if (topic) markAsInProgress(topic.id);

    return `[Quiz: ${topic.title}]

❓ ${quiz.question}

${quiz.options.map((opt, i) => `${String.fromCharCode(65 + i)}) ${opt}`).join('\n')}

(Correct answer stored internally for verification)
[ANSWER_KEY: ${quiz.answer}]`;
}

export function trackProgressTool(topicKeyword, status, misconception) {
    if (!topicKeyword) return 'Error: No topic provided';

    const topic = findTopicByKeyword(topicKeyword);
    const topicId = topic?.id || topicKeyword;
    const topicName = topic?.title || topicKeyword;

    switch (status) {
        case 'mastered':
            markAsMastered(topicId);
            return `[Progress Tracked] ✅ "${topicName}" marked as MASTERED! Great job!`;
        case 'struggling':
            recordStruggle(topicId, misconception);
            return `[Progress Tracked] 📝 Recorded difficulty with "${topicName}".${misconception ? ` Misconception: ${misconception}` : ''}`;
        case 'in_progress':
        default:
            markAsInProgress(topicId);
            return `[Progress Tracked] 📚 "${topicName}" marked as IN PROGRESS.`;
    }
}
