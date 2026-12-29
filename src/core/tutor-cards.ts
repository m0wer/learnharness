export interface TutorCard {
	id: string;
	question: string;
	answer: string;
	version: number;
	messageId?: string;
	suspended: boolean;
}
